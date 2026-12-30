# DeFormer for Audacity

An Audacity 3.7 module for Windows that splits the selected audio into stems with Meta's
[DeFormer](https://github.com/facebookresearch/DeFormer). Each stem lands as a new track, lined up
with the selection, and one Undo takes them all away.

It is separate from the Atomica app; it only shares the Python runner in `src/main/stems`.

## Install

Close Audacity, then:

```powershell
.\install.ps1
```

In Audacity, set **mod-deformer** to Enabled under Edit > Preferences > Modules and restart it.

## Use

Select some audio (up to 10 minutes) and choose **Tools > Split into Stems (DeFormer)**. If several
tracks are selected, their mix is what gets split.

The first split offers to download PyTorch (several GB) and the model (610 MB for Best, 184 MB for
Fast) into `%LOCALAPPDATA%\deformer-audacity`. If Atomica has already downloaded them, its copy in
`%APPDATA%\Atomica\stems` is used instead. This needs `uv` or Python 3.10 to 3.13. The model runs on
an NVIDIA or Intel GPU, or slowly on the CPU.

Rough times on an Intel Arc Pro B70, extrapolated from short clips: a minute of audio takes about 5
minutes with Best and a bit under 2 with Fast.

**If the model crashes while loading:** during development PyTorch's Intel libraries (MKL's SYCL part)
crashed on every load for about 15 minutes, then worked again by themselves. The cause isn't known.
Waiting or restarting the computer is the thing to try.

## Build

```powershell
.\build.ps1
```

This needs Visual Studio 2022 with C++, CMake, git, and Audacity installed. A module only loads in
the Audacity series it was built for, so 3.7 builds do not work in Audacity 4.

## License

This folder is GPL-3.0-or-later, because the module links against Audacity.

DeFormer's code and model are CC BY-NC 4.0: non-commercial use only. Neither is included here. They
run in a separate Python process and are downloaded from Meta after you accept the license.
