#!/usr/bin/env python3
"""
离线语音转写：把 16kHz 单声道 WAV 转成带时间戳的文字。

由 Bot 的 media.ts 调用，只处理 Bot 已经下载到本机的附件；
不联网，模型必须在本机 Hugging Face 缓存里。
"""
import json
import os
import sys
import time
import wave
from pathlib import Path

import numpy as np
from faster_whisper import WhisperModel


def main() -> int:
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "usage: transcribe.py <wav> <output> [model] [language]"}))
        return 2

    wav_path = Path(sys.argv[1])
    output_path = Path(sys.argv[2])
    model_name = sys.argv[3] if len(sys.argv) > 3 else "small"
    language = sys.argv[4] if len(sys.argv) > 4 else "zh"
    started = time.time()

    try:
        with wave.open(str(wav_path), "rb") as wav:
            if wav.getnchannels() != 1 or wav.getframerate() != 16000 or wav.getsampwidth() != 2:
                raise ValueError("需要 16kHz 单声道 16-bit WAV")
            audio = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16)
            audio = audio.astype(np.float32) / 32768.0

        model = WhisperModel(
            model_name,
            device="cpu",
            compute_type="int8",
            cpu_threads=min(4, os.cpu_count() or 4),
            local_files_only=True,
        )
        segments, info = model.transcribe(
            audio,
            language=language,
            beam_size=5,
            vad_filter=True,
            condition_on_previous_text=False,
        )

        lines = []
        for segment in segments:
            text = segment.text.strip()
            if text:
                lines.append(f"[{segment.start:.1f}-{segment.end:.1f}] {text}")
        if not lines:
            lines.append("（没有识别到语音）")

        header = (
            f"# 语音转写（faster-whisper {model_name}，语言 {info.language}，"
            f"时长 {info.duration:.1f} 秒，可能有识别错误）"
        )
        output_path.write_text(header + "\n" + "\n".join(lines) + "\n", encoding="utf-8")
        print(
            json.dumps(
                {
                    "ok": True,
                    "segments": len(lines),
                    "chars": sum(len(line) for line in lines),
                    "elapsed": round(time.time() - started, 1),
                },
                ensure_ascii=False,
            )
        )
        return 0
    except Exception as exc:  # noqa: BLE001 - 错误要回给 Node 侧，由它决定降级
        print(json.dumps({"ok": False, "error": str(exc)[:200]}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
