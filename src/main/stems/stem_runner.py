"""Split one stereo clip into DeFormer's stems. Started by stems.js, one process per split.

    python stem_runner.py --code DIR --ckpt FILE --input mix.f32 --out DIR [--device auto]

Input: raw little-endian float32, 44.1 kHz, left channel then right. Output: <stem>.f32, same
layout. Progress goes to stdout as one JSON object per line.

The DeFormer package itself is downloaded at setup, not shipped here: it is CC BY-NC 4.0.
This drives its public modules but decodes one stem at a time and slices the big layers, because the
stock forward pass ran out of memory on a 32 GB Intel Arc GPU.
"""
import argparse
import json
import os
import sys


def emit(**msg):
    print(json.dumps(msg), flush=True)


def pick_device(torch, want):
    if want != "auto":
        return want
    if torch.cuda.is_available():
        return "cuda"
    if hasattr(torch, "xpu") and torch.xpu.is_available():
        return "xpu"
    return "cpu"


def slice_layers(torch, layers, rows=8, tokens=65536):
    """Run the attention and MLP layers a slice at a time.

    Batch rows never mix in attention and tokens never mix in the MLP, so the result is the same;
    only the peak memory changes.
    """
    def sliced(forward, size, flatten):
        def run(self, x):
            flat = x.reshape(-1, x.shape[-1]) if flatten else x
            if flat.shape[0] <= size:
                return forward(self, x)
            out = None
            for i in range(0, flat.shape[0], size):
                part = forward(self, flat[i:i + size])
                if out is None:
                    out = torch.empty((flat.shape[0], *part.shape[1:]), dtype=part.dtype, device=part.device)
                out[i:i + size] = part
            return out.reshape(x.shape)
        return run

    layers.ResidualAttention.forward = sliced(layers.ResidualAttention.forward, rows, False)
    layers.ResidualMLP.forward = sliced(layers.ResidualMLP.forward, tokens, True)


def separate_window(torch, F, model, mix, device):
    """mix [2, L] on CPU -> stems [K, 2, L] on CPU."""
    cfg = model.cfg
    length = mix.shape[-1]
    spec = model._stft(F.pad(mix[None].to(device), (0, cfg.stft_padding())))
    stems = []
    with torch.autocast(device, dtype=torch.bfloat16, enabled=device != "cpu"):
        latent, levels = model._encode(spec)
        slots = model.bottleneck(latent)
        for k in range(model.n_slots):
            x = slots[:, k].permute(0, 3, 1, 2)
            for fuse, up, (skip, sizes, sizes_in) in zip(model.fusions, model.upsamplers, reversed(levels)):
                x = fuse(x, skip)
                up = up.slots[k] if hasattr(up, "slots") else up
                x = up(x, sizes, sizes_in)
            stems.append(model._istft(x, 1)[0, 0, :, :length].float().cpu())
    return torch.stack(stems)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--code", required=True)
    p.add_argument("--ckpt", required=True)
    p.add_argument("--input", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--device", default="auto")
    args = p.parse_args()

    emit(type="status", msg="Loading the stem model…")
    sys.path.insert(0, args.code)
    import numpy as np
    import torch
    import torch.nn.functional as F
    from deformer.model import layers
    from deformer.inference import Separator, load_model

    device = pick_device(torch, args.device)
    slice_layers(torch, layers)
    model = load_model(args.ckpt, device)
    emit(type="device", device=device)

    mix = torch.from_numpy(np.fromfile(args.input, dtype="<f4").reshape(2, -1).copy())
    n = mix.shape[-1]
    seg = model.cfg.segment_samples
    mix = F.pad(mix, (0, max(0, seg - n)))
    starts = Separator(model)._window_starts(mix.shape[-1])

    # Overlap-add with a floored Hann window, divided by the weight that actually accumulated.
    weight = torch.hann_window(seg, periodic=True).clamp_min(1e-2)
    acc = torch.zeros(model.n_slots, 2, mix.shape[-1])
    norm = torch.zeros(mix.shape[-1])
    emit(type="progress", done=0, total=len(starts))
    with torch.no_grad():
        for i, s in enumerate(starts):
            acc[..., s:s + seg] += separate_window(torch, F, model, mix[:, s:s + seg], device) * weight
            norm[s:s + seg] += weight
            emit(type="progress", done=i + 1, total=len(starts))
    stems = (acc / norm)[..., :n]
    if not torch.isfinite(stems).all():
        raise RuntimeError("the model returned invalid audio")

    os.makedirs(args.out, exist_ok=True)
    names = list(model.cfg.sources)
    for name, stem in zip(names, stems):
        stem.numpy().astype("<f4").tofile(os.path.join(args.out, f"{name}.f32"))
    peak = getattr(torch, device).max_memory_allocated() if device in ("cuda", "xpu") else 0
    emit(type="done", stems=names, peak_gb=round(peak / 1e9, 1))


if __name__ == "__main__":
    try:
        main()
    except Exception as err:  # reported to the app as one line; the traceback goes to stderr
        emit(type="error", error=f"{type(err).__name__}: {err}"[:500])
        raise
