// mod-deformer: an Audacity module that splits the selected audio into stems with Meta's DeFormer.
//
// SPDX-License-Identifier: GPL-3.0-or-later (it links against Audacity)
//
// Adds Tools > Split into Stems (DeFormer). The selection is mixed to 44.1 kHz stereo and handed to
// Atomica's stem_runner.py in a separate Python process; each stem comes back as a new track.
// DeFormer itself is CC BY-NC 4.0 and is not included: setup.ps1 downloads it from Meta after the
// user has seen the license.

#include <wx/wx.h>

#include <algorithm>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#include "BasicUI.h"
#include "CommandContext.h"
#include "CommandManager.h"
#include "CommonCommandFlags.h"
#include "Internat.h"
#include "Mix.h"
#include "MixAndRender.h"
#include "ModuleConstants.h"
#include "Prefs.h"
#include "Project.h"
#include "ProjectHistory.h"
#include "ProjectWindows.h"
#include "StretchingSequence.h"
#include "ViewInfo.h"
#include "WaveTrack.h"

#include <windows.h>

namespace fs = std::filesystem;
using namespace BasicUI;

namespace {

constexpr double kRate = 44100.0;
constexpr double kMaxSeconds = 600.0; // the runner keeps every stem in memory, about 0.5 GB a minute
constexpr double kSilentBelowDb = 30.0; // same rule as Atomica: this far under the loudest is bleed
constexpr double kSilentFloorDb = -55.0;
const wchar_t *kCodeDir = L"DeFormer-479901744958475bca09d0c1e52ae088752fb056";

struct ModelFile { const wchar_t *file; uintmax_t bytes; const wchar_t *id; };
const ModelFile kModels[] = {
   { L"deformer_m.pt", 610106807, L"m" },
   { L"deformer_s.pt", 184163829, L"s" },
};

TranslatableString Title() { return Verbatim("DeFormer stem splitting"); }

void ShowError(const wxString &text)
{
   ShowMessageBox(Verbatim(text),
      MessageBoxOptions{}.Caption(Title()).IconStyle(Icon::Error));
}

fs::path EnvPath(const wchar_t *name)
{
   wchar_t buf[32768];
   const auto n = GetEnvironmentVariableW(name, buf, 32768);
   return n && n < 32768 ? fs::path(buf) : fs::path{};
}

bool Exists(const fs::path &p) { std::error_code ec; return fs::exists(p, ec); }

fs::path Python(const fs::path &root) { return root / L"env" / L"Scripts" / L"python.exe"; }

bool RuntimeReady(const fs::path &root)
{
   return Exists(root / L"env.json") && Exists(Python(root))
      && Exists(root / kCodeDir / L"deformer" / L"__init__.py");
}

bool WeightsReady(const fs::path &root, const ModelFile &model)
{
   std::error_code ec;
   return fs::file_size(root / L"weights" / model.file, ec) == model.bytes && !ec;
}

// Atomica's own download is used when it is there, so PyTorch isn't on the disk twice.
fs::path FindRoot()
{
   if (auto p = EnvPath(L"DEFORMER_STEMS_DIR"); !p.empty())
      return p;
   const auto atomica = EnvPath(L"APPDATA") / L"Atomica" / L"stems";
   if (RuntimeReady(atomica))
      return atomica;
   return EnvPath(L"LOCALAPPDATA") / L"deformer-audacity";
}

struct Handle {
   HANDLE h = nullptr;
   Handle() = default;
   Handle(const Handle &) = delete;
   Handle &operator=(const Handle &) = delete;
   ~Handle() { Close(); }
   void Close() { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); h = nullptr; }
};

// A folder for one split, deleted with everything in it afterwards.
struct WorkDir {
   fs::path path;
   WorkDir()
   {
      wchar_t tmp[MAX_PATH + 1];
      GetTempPathW(MAX_PATH + 1, tmp);
      path = fs::path(tmp) / (L"deformer-audacity-" + std::to_wstring(GetCurrentProcessId())
         + L"-" + std::to_wstring(GetTickCount64()));
      fs::create_directories(path);
   }
   ~WorkDir()
   {
      // A model that was just cancelled holds on to its files for a moment.
      std::error_code ec;
      for (int i = 0; i < 50; ++i) {
         fs::remove_all(path, ec);
         if (!ec)
            break;
         Sleep(100);
      }
   }
};

void WriteResource(const wchar_t *name, const fs::path &to)
{
   HMODULE self{};
   GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
      | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
      reinterpret_cast<LPCWSTR>(&WriteResource), &self);
   const auto res = FindResourceW(self, name, RT_RCDATA);
   const auto data = static_cast<const char *>(LockResource(LoadResource(self, res)));
   std::ofstream out(to, std::ios::binary);
   out.write(data, SizeofResource(self, res));
   if (!data || !out.flush())
      throw std::runtime_error("could not write to the temp folder");
}

// A child process whose whole tree dies with it (a venv's python.exe only launches the real one).
class Child {
public:
   Child(std::wstring cmd, const fs::path &cwd, const fs::path &log, bool console)
   {
      mJob.h = CreateJobObjectW(nullptr, nullptr);
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit{};
      limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      SetInformationJobObject(mJob.h, JobObjectExtendedLimitInformation, &limit, sizeof limit);

      STARTUPINFOW si{ sizeof si };
      Handle write, err, in;
      if (!console) {
         SECURITY_ATTRIBUTES inherit{ sizeof inherit, nullptr, TRUE };
         CreatePipe(&mRead.h, &write.h, &inherit, 0);
         SetHandleInformation(mRead.h, HANDLE_FLAG_INHERIT, 0);
         err.h = CreateFileW(log.c_str(), GENERIC_WRITE, FILE_SHARE_READ, &inherit, CREATE_ALWAYS, 0, nullptr);
         in.h = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, 0, nullptr);
         si.dwFlags = STARTF_USESTDHANDLES;
         si.hStdOutput = write.h;
         si.hStdError = err.h;
         si.hStdInput = in.h;
      }
      PROCESS_INFORMATION pi{};
      const DWORD flags = CREATE_SUSPENDED | (console ? CREATE_NEW_CONSOLE : CREATE_NO_WINDOW);
      if (!CreateProcessW(nullptr, cmd.data(), nullptr, nullptr, !console, flags, nullptr,
            cwd.c_str(), &si, &pi))
         throw std::runtime_error("could not start " + wxString(cmd).BeforeFirst(' ').ToStdString()
            + " (error " + std::to_string(GetLastError()) + ")");
      mProcess.h = pi.hProcess;
      AssignProcessToJobObject(mJob.h, pi.hProcess);
      ResumeThread(pi.hThread);
      CloseHandle(pi.hThread);
   }

   // True once the process has ended; waits up to ms.
   bool Wait(DWORD ms) { return WaitForSingleObject(mProcess.h, ms) == WAIT_OBJECT_0; }

   DWORD ExitCode() const { DWORD code = 1; GetExitCodeProcess(mProcess.h, &code); return code; }

   // Complete lines printed since the last call.
   std::vector<std::string> Lines()
   {
      DWORD avail = 0;
      while (PeekNamedPipe(mRead.h, nullptr, 0, nullptr, &avail, nullptr) && avail) {
         char buf[4096];
         DWORD got = 0;
         if (!ReadFile(mRead.h, buf, std::min<DWORD>(avail, sizeof buf), &got, nullptr) || !got)
            break;
         mText.append(buf, got);
      }
      std::vector<std::string> lines;
      for (size_t at; (at = mText.find('\n')) != std::string::npos; mText.erase(0, at + 1))
         lines.push_back(mText.substr(0, at));
      return lines;
   }

private:
   Handle mJob, mProcess, mRead; // closing the job kills whatever still runs
   std::string mText;
};

// The runner prints flat JSON objects written by json.dumps; these read one field.
std::string JsonText(const std::string &line, const std::string &key)
{
   const auto mark = "\"" + key + "\": \"";
   auto at = line.find(mark);
   std::string out;
   if (at == std::string::npos)
      return out;
   for (at += mark.size(); at < line.size() && line[at] != '"'; ++at) {
      if (line[at] == '\\' && at + 1 < line.size())
         ++at;
      out += line[at];
   }
   return out;
}

int JsonInt(const std::string &line, const std::string &key)
{
   const auto mark = "\"" + key + "\": ";
   const auto at = line.find(mark);
   return at == std::string::npos ? 0 : std::atoi(line.c_str() + at + mark.size());
}

std::wstring Quote(const fs::path &p) { return L"\"" + p.wstring() + L"\""; }

struct Options { int model = 0; bool skipSilent = true; bool mute = true; };

class OptionsDialog final : public wxDialog {
public:
   OptionsDialog(wxWindow *parent, Options &options)
      : wxDialog(parent, wxID_ANY, "Split into Stems (DeFormer)"), mOptions{ options }
   {
      auto top = new wxBoxSizer(wxVERTICAL);
      const wxString models[] = { "Best (slower)", "Fast (lower quality)" };
      mModel = new wxRadioBox(this, wxID_ANY, "Quality", wxDefaultPosition, wxDefaultSize, 2, models, 1);
      mModel->SetSelection(options.model);
      mSkip = new wxCheckBox(this, wxID_ANY, "Leave out stems that are nearly silent");
      mSkip->SetValue(options.skipSilent);
      mMute = new wxCheckBox(this, wxID_ANY, "Mute the original tracks");
      mMute->SetValue(options.mute);
      top->Add(mModel, 0, wxEXPAND | wxALL, 10);
      top->Add(mSkip, 0, wxLEFT | wxRIGHT | wxBOTTOM, 10);
      top->Add(mMute, 0, wxLEFT | wxRIGHT | wxBOTTOM, 10);
      top->Add(new wxStaticText(this, wxID_ANY, "DeFormer is by Meta, for non-commercial use only (CC BY-NC 4.0)."),
         0, wxLEFT | wxRIGHT | wxBOTTOM, 10);
      top->Add(CreateButtonSizer(wxOK | wxCANCEL), 0, wxEXPAND | wxALL, 10);
      SetSizerAndFit(top);
      CentreOnParent();
   }

   bool Ask()
   {
      if (ShowModal() != wxID_OK)
         return false;
      mOptions = { mModel->GetSelection(), mSkip->GetValue(), mMute->GetValue() };
      return true;
   }

private:
   Options &mOptions;
   wxRadioBox *mModel;
   wxCheckBox *mSkip, *mMute;
};

// Returns false when the user said no or stopped it.
bool Setup(const fs::path &root, const ModelFile &model)
{
   const bool runtime = !RuntimeReady(root);
   wxString text = "DeFormer is not on this computer yet. This will download ";
   if (runtime)
      text += "PyTorch (several GB) and ";
   text += wxString::Format("the model (%d MB) from Meta into\n%s\n\n",
      static_cast<int>(model.bytes / 1000000), root.wstring());
   text += "DeFormer's code and model are licensed CC BY-NC 4.0: you may use them, and the stems they "
      "make, for non-commercial purposes only.\nhttps://creativecommons.org/licenses/by-nc/4.0/\n\n"
      "Download it now?";
   if (ShowMessageBox(Verbatim(text), MessageBoxOptions{}.Caption(Title())
         .ButtonStyle(Button::YesNo).DefaultIsNo()) != MessageBoxResult::Yes)
      return false;

   WorkDir work;
   const auto script = work.path / L"setup.ps1";
   WriteResource(L"SETUP", script);
   Child child(L"powershell.exe -NoProfile -ExecutionPolicy Bypass -File " + Quote(script)
      + L" -Root " + Quote(root) + L" -Model " + model.id + L" -Pause", work.path, {}, true);
   auto progress = MakeProgress(Title(),
      Verbatim("Downloading DeFormer. Details are in the setup window."),
      ProgressShowCancel | ProgressHideTime);
   while (!child.Wait(100))
      if (progress->Poll(0, 1) != ProgressResult::Success)
         return false;
   if (child.ExitCode() != 0 || !RuntimeReady(root) || !WeightsReady(root, model))
      throw std::runtime_error("The setup did not finish. Try again to pick up where it stopped.");
   return true;
}

struct Stem { std::string name; std::vector<float> pcm; double db; }; // pcm: left half, right half

std::vector<Stem> RunModel(const fs::path &root, const ModelFile &model, const fs::path &work,
   bool &cancelled)
{
   const auto runner = work / L"stem_runner.py", log = work / L"errors.txt", out = work / L"out";
   WriteResource(L"RUNNER", runner);
   SetEnvironmentVariableW(L"PYTHONUTF8", L"1");
   Child child(Quote(Python(root)) + L" " + Quote(runner) + L" --code " + Quote(root / kCodeDir)
      + L" --ckpt " + Quote(root / L"weights" / model.file) + L" --input " + Quote(work / L"mix.f32")
      + L" --out " + Quote(out), work, log, false);

   auto progress = MakeProgress(Title(), Verbatim("Loading the model..."),
      ProgressShowCancel | ProgressHideTime);
   int done = 0, total = 0;
   std::string names, error, device;
   bool ended = false;
   while (!ended) {
      ended = child.Wait(100); // before reading, so nothing printed last is missed
      for (const auto &line : child.Lines()) {
         const auto type = JsonText(line, "type");
         if (type == "device")
            device = JsonText(line, "device");
         else if (type == "progress") {
            done = JsonInt(line, "done");
            total = JsonInt(line, "total");
            progress->SetMessage(Verbatim(wxString::Format("Splitting%s, part %d of %d...",
               device == "cpu" ? " on the CPU (slow)" : "", std::min(done + 1, total), total)));
         }
         else if (type == "done")
            names = line.substr(line.find('[') + 1, line.find(']') - line.find('[') - 1);
         else if (type == "error")
            error = JsonText(line, "error");
      }
      if (!ended && progress->Poll(done, std::max(total, 1)) != ProgressResult::Success) {
         cancelled = true;
         return {};
      }
   }
   if (child.ExitCode() != 0 || names.empty()) {
      if (error.find("out of memory") != std::string::npos || error.find("OUT_OF_DEVICE_MEMORY") != std::string::npos)
         error = "The GPU ran out of memory. Close other programs that use it, or try the Fast model.";
      if (error.empty()) {
         std::ifstream in(log);
         for (std::string line; std::getline(in, line);)
            if (!line.empty())
               error = line;
      }
      throw std::runtime_error(!error.empty() ? error
         : wxString::Format("The model crashed (code %08lX) without saying why. Try again in a few "
              "minutes, or restart the computer.", child.ExitCode()).ToStdString());
   }

   std::vector<Stem> stems;
   for (size_t at = names.find('"'); at != std::string::npos; at = names.find('"', at + 1)) {
      const auto end = names.find('"', at + 1);
      Stem stem{ names.substr(at + 1, end - at - 1) };
      at = end;
      const auto file = out / (stem.name + ".f32");
      stem.pcm.resize(fs::file_size(file) / sizeof(float));
      std::ifstream in(file, std::ios::binary);
      in.read(reinterpret_cast<char *>(stem.pcm.data()), stem.pcm.size() * sizeof(float));
      double sum = 0;
      for (const float x : stem.pcm)
         sum += double(x) * x;
      stem.db = 10 * std::log10(sum / std::max<size_t>(stem.pcm.size(), 1) + 1e-12);
      stems.push_back(std::move(stem));
   }
   return stems;
}

wxString TrackName(const std::string &stem)
{
   auto name = wxString::FromUTF8(stem);
   if (name == "sfx")
      return "SFX";
   if (name == "ac_guitar")
      return "Acoustic guitar";
   if (name == "e_guitar")
      return "Electric guitar";
   if (name == "pitched_perc")
      return "Pitched percussion";
   name.Replace("_", " ");
   return name.Left(1).Upper() + name.Mid(1);
}

void Split(AudacityProject &project)
{
   auto &tracks = TrackList::Get(project);
   const auto &region = ViewInfo::Get(project).selectedRegion;
   std::vector<WaveTrack *> sources;
   double start = 1e300, end = 0;
   bool mono = true;
   Mixer::Inputs inputs;
   for (auto track : tracks.Selected<WaveTrack>()) {
      sources.push_back(track);
      start = std::min(start, track->GetStartTime());
      end = std::max(end, track->GetEndTime());
      mono = mono && track->NChannels() == 1 && track->GetPan() == 0;
      inputs.emplace_back(StretchingSequence::Create(*track, track->GetClipInterfaces()),
         GetEffectStages(*track));
   }
   start = std::max(start, region.t0());
   end = std::min(end, region.t1());
   if (sources.empty() || end - start < 0.05)
      return ShowError("Select some audio first.");
   if (end - start > kMaxSeconds)
      return ShowError(wxString::Format("Select %d minutes or less at a time.", int(kMaxSeconds / 60)));

   Options options;
   options.model = gPrefs->ReadLong("/DeFormer/Model", 0) == 1;
   gPrefs->Read("/DeFormer/SkipSilent", &options.skipSilent, true);
   gPrefs->Read("/DeFormer/MuteOriginals", &options.mute, true);
   if (!OptionsDialog(&GetProjectFrame(project), options).Ask())
      return;
   gPrefs->Write("/DeFormer/Model", long(options.model));
   gPrefs->Write("/DeFormer/SkipSilent", options.skipSilent);
   gPrefs->Write("/DeFormer/MuteOriginals", options.mute);
   gPrefs->Flush();

   const auto root = FindRoot();
   const auto &model = kModels[options.model];
   if ((!RuntimeReady(root) || !WeightsReady(root, model)) && !Setup(root, model))
      return;

   WorkDir work;
   {
      std::vector<float> mix[2];
      constexpr size_t block = 65536;
      Mixer mixer(std::move(inputs), std::nullopt, true, Mixer::WarpOptions{ static_cast<const BoundedEnvelope *>(nullptr) },
         start, end, 2, block, false, kRate, floatSample);
      while (const auto n = mixer.Process())
         for (int c = 0; c < 2; ++c) {
            const auto from = reinterpret_cast<const float *>(mixer.GetBuffer(c));
            mix[c].insert(mix[c].end(), from, from + n);
         }
      std::ofstream file(work.path / L"mix.f32", std::ios::binary);
      for (const auto &ch : mix)
         file.write(reinterpret_cast<const char *>(ch.data()), ch.size() * sizeof(float));
      if (!file.flush())
         throw std::runtime_error("Could not write to the temp folder. Is the disk full?");
   }

   bool cancelled = false;
   const auto stems = RunModel(root, model, work.path, cancelled);
   if (cancelled)
      return;

   double loudest = -200;
   for (const auto &stem : stems)
      loudest = std::max(loudest, stem.db);
   std::vector<std::shared_ptr<WaveTrack>> added;
   for (const auto &stem : stems) {
      if (options.skipSilent && (stem.db < loudest - kSilentBelowDb || stem.db < kSilentFloorDb))
         continue;
      const auto half = stem.pcm.size() / 2;
      auto track = WaveTrackFactory::Get(project).Create(mono ? 1 : 2, floatSample, kRate);
      std::vector<float> middle;
      if (mono) {
         middle.resize(half);
         for (size_t i = 0; i < half; ++i)
            middle[i] = (stem.pcm[i] + stem.pcm[half + i]) / 2;
      }
      size_t c = 0;
      for (const auto channel : track->Channels()) {
         const auto from = mono ? middle.data() : stem.pcm.data() + half * c++;
         channel->AppendBuffer(reinterpret_cast<constSamplePtr>(from), floatSample, half, 1, floatSample);
      }
      track->Flush();
      track->MoveTo(start);
      track->SetName(TrackName(stem.name));
      added.push_back(track);
   }
   if (added.empty())
      return ShowError("Every stem came back nearly silent, so no tracks were added.");
   for (const auto &track : added)
      tracks.Add(track);
   if (options.mute)
      for (const auto track : sources)
         track->SetMute(true);
   ProjectHistory::Get(project).PushState(
      Verbatim("Split into stems with DeFormer"), Verbatim("Split into Stems"));
}

void OnSplit(const CommandContext &context)
{
   try {
      Split(context.project);
   }
   catch (const std::exception &e) {
      ShowError(wxString::FromUTF8(e.what()));
   }
}

using namespace MenuRegistry;
AttachedItem sAttachment{
   Section(wxT("DeFormer"),
      Command(wxT("DeFormerSplit"), Verbatim("Split into Stems (DeFormer)..."), OnSplit,
         AudioIONotBusyFlag() | TimeSelectedFlag() | WaveTracksSelectedFlag())),
   wxT("Tools")
};

} // namespace

DEFINE_MODULE_ENTRIES
