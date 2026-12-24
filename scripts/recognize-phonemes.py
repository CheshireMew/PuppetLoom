"""Offline acoustic analysis for author lip-sync. All timestamps refer to the decoded audio."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

import numpy as np
import onnxruntime as ort

RATE = 16000
HOP = 320
BLOCK = 512
CHUNK = RATE * 16
CONTEXT = RATE


def voice_scores(samples, model):
    # Silero v5+ ONNX has a recurrent state and expects the last 64 samples of context.
    state = np.zeros((2, 1, 128), np.float32)
    data = np.pad(samples, (64, BLOCK))
    scores = []
    for offset in range(0, len(samples), BLOCK):
        probability, state = model.run(None, {
            "input": data[None, offset:offset + BLOCK + 64],
            "state": state, "sr": np.array(RATE, np.int64)
        })
        scores.append(probability.item())
    return np.array(scores)


def recognize(samples, scores, model, vocabulary):
    # Overlap only for model context. Each output timestamp belongs to one chunk.
    events = []
    for first in range(0, len(samples), CHUNK):
        last = min(first + CHUNK, len(samples))
        start = max(0, first - CONTEXT)
        stop = min(len(samples), last + CONTEXT)
        if scores[start // BLOCK: (stop + BLOCK - 1) // BLOCK].max() < .46:
            continue
        signal = samples[start:stop]
        if len(signal) < RATE:
            signal = np.pad(signal, (0, RATE - len(signal)))
        signal = (signal - signal.mean()) / np.sqrt(signal.var() + 1e-7)
        inputs = {"input_values": signal[None, :]}
        if any(item.name == "attention_mask" for item in model.get_inputs()):
            inputs["attention_mask"] = np.ones((1, len(signal)), np.int64)
        logits = model.run(None, inputs)[0][0]
        if logits.shape[1] != len(vocabulary):
            raise ValueError("Mismatched CTC vocabulary")
        probs = np.exp(logits - logits.max(axis=1, keepdims=True))
        probs /= probs.sum(axis=1, keepdims=True)
        previous = -1
        for index, row in enumerate(probs):
            sample = start + HOP * index + 200
            if not first <= sample < last:
                continue
            key = int(row.argmax())
            symbol = vocabulary[key]
            same, previous = key == previous, key
            if key < 4:
                # A weak labial alternative between vowels can anticipate rounding.
                # Keep this separate from decoded phones. Never call it a recognized W.
                if key == 0 and row[0] < .55:
                    labial = sum(row[i] for i, label in vocabulary.items() if label in ("w", "v", "m", "β", "ʋ"))
                    if labial > .28:
                        events.append((sample, "~labial", float(labial)))
                continue
            if same and events and events[-1][1] == symbol:
                if row[key] > events[-1][2]:
                    events[-1] = (sample, symbol, float(row[key]))
            elif row[key] > .10:
                events.append((sample, symbol, float(row[key])))
    return events


def cues_from_events(samples, scores, events):
    if not events:
        return []
    # CTC peaks are sparse. Keep the actual energy of a held vowel until its
    # release, and split long gaps instead of holding a phone over silence.
    envelope = np.sqrt(np.mean(np.pad(samples, (0, -len(samples) % 160))
                               .reshape(-1, 160) ** 2, axis=1))
    clusters = []
    for event in events:
        gap = event[0] - clusters[-1][-1][0] if clusters else 0
        quiet = False
        if gap > .18 * RATE:
            region = envelope[clusters[-1][-1][0] // 160:event[0] // 160]
            quiet = np.convolve((region < max(.003, region.max() * .08)).astype(int),
                                np.ones(9), mode="valid").max() >= 9
        if not clusters or gap > RATE * 1.5 or quiet:
            clusters.append([])
        clusters[-1].append(event)
    result = []
    for cluster in clusters:
        phones = [e for e in cluster if not e[1].startswith("~")]
        if not phones:
            continue
        first, last = phones[0][0], phones[-1][0]
        left = max(0, first // BLOCK - 4)
        right = last // BLOCK + 14
        if scores[left:right].max() < .46:
            continue
        if len(phones) == 1 and (phones[0][2] < .4 or scores[left:right].max() < .68):
            continue
        a, b = first // 160, last // 160
        reference = max(.001, float(np.percentile(envelope[max(0, a - 3):b + 10], 85)))
        start = max(0, a - 2)
        while start > max(0, a - 12) and envelope[start - 1] > .14 * reference:
            start -= 1
        end = b + 1
        while end < min(len(envelope), b + 150) and envelope[end] > .13 * reference:
            if end > b + 38 and scores[(end * 160) // BLOCK] < .08:
                break
            end += 1
        end = min(end + 2, len(envelope))
        for i, (sample, symbol, confidence) in enumerate(phones):
            lo = (sample + phones[i - 1][0]) / 2 / RATE if i else start / 100
            hi = (sample + phones[i + 1][0]) / 2 / RATE if i + 1 < len(phones) else end / 100
            lo = max(lo, result[-1]["end"] if result else 0)
            hi = min(hi, len(samples) / RATE)
            if hi <= lo:
                continue
            # A stop may align to the burst. Include the preceding constriction.
            if symbol in ("t", "d", "k", "p", "b", "tʃ", "tɕ") and result and i:
                lo = max(lo - .022, result[-1]["start"] + .012)
                result[-1]["end"] = round(lo, 5)
            cue = dict(phone=symbol, start=round(lo, 5), end=round(hi, 5),
                       peak=round(sample / RATE, 5), confidence=round(confidence, 4))
            if i and any(phones[i - 1][0] < pos < sample and token == "~labial"
                         for pos, token, _ in cluster):
                cue["labialTransition"] = True
            result.append(cue)
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    directory = args.model_dir
    pcm = subprocess.check_output([args.ffmpeg, "-nostdin", "-v", "error", "-i", args.audio,
                                   "-map", "0:a:0", "-ac", "1", "-ar", str(RATE),
                                   "-t", "3601", "-f", "f32le", "-"])
    samples = np.frombuffer(pcm, np.float32)
    if not 0 < len(samples) <= 3600 * RATE or not np.isfinite(samples).all():
        raise ValueError("Expected finite audio with a duration of up to one hour")
    options = ort.SessionOptions()
    options.intra_op_num_threads = min(6, os.cpu_count() or 1)

    def session(name):
        return ort.InferenceSession(str(directory / name), options, providers=["CPUExecutionProvider"])

    vocab = json.loads((directory / "vocab.json").read_text(encoding="utf8"))
    scores = voice_scores(samples, session("silero_vad.onnx"))
    events = recognize(samples, scores, session("model_quantized.onnx"), {v: k for k, v in vocab.items()})
    cues = cues_from_events(samples, scores, events)
    # Relative energy, only in speech regions. No raw audio is stored.
    energies = []
    for cue in cues:
        for tick in range(round(cue["start"] * 100), round(cue["end"] * 100)):
            signal = samples[tick * 160:(tick + 1) * 160]
            energies.append([tick / 100, round(float(np.mean(signal ** 2) ** .5), 6)])
    print(json.dumps(dict(engine="silero+wav2vec2-ctc", duration=len(samples) / RATE,
                          cues=cues, energies=energies), allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
