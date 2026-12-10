"""Minimal OpenAI-compatible /v1/chat/completions server for Qwen/Qwen2.5-Omni-3B.

Text output only: the talker (speech head) is disabled and generate() is called with generation_mode="text".
Accepts message content parts: {"type":"text"}, {"type":"input_audio","input_audio":{"data":b64,"format":"wav"}},
{"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}.

  ~/.venvs/soundbench-qwen/bin/python audition/qwen_server.py --port 8765
"""
import argparse
import base64
import json
import tempfile
import time
import uuid
from types import SimpleNamespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

import torch
from qwen_omni_utils import process_mm_info
from transformers import Qwen2_5OmniForConditionalGeneration, Qwen2_5OmniProcessor

MODEL_ID = 'Qwen/Qwen2.5-Omni-3B'
TMP = Path(tempfile.mkdtemp(prefix='qwen-omni-'))
LOCK = Lock()


def load(device):
    t0 = time.time()
    model = Qwen2_5OmniForConditionalGeneration.from_pretrained(MODEL_ID, dtype=torch.bfloat16, device_map=device)
    model.disable_talker()  # frees the speech head; we only want text
    # transformers 5.27 bug: generate() reads self.talker.codec_pad_token even in text mode.
    # A plain attribute stub satisfies it without re-enabling the talker.
    if not hasattr(model, 'talker'):
        object.__setattr__(model, 'talker', SimpleNamespace(codec_pad_token=0))
    processor = Qwen2_5OmniProcessor.from_pretrained(MODEL_ID)
    print(f'loaded {MODEL_ID} on {device} in {time.time() - t0:.1f}s', flush=True)
    return model, processor


def to_conversation(messages):
    conv = []
    for m in messages:
        content = m['content']
        if isinstance(content, str):
            parts = [{'type': 'text', 'text': content}]
        else:
            parts = []
            for p in content:
                if p['type'] == 'text':
                    parts.append({'type': 'text', 'text': p['text']})
                elif p['type'] == 'input_audio':
                    f = TMP / f'{uuid.uuid4().hex}.{p["input_audio"].get("format", "wav")}'
                    f.write_bytes(base64.b64decode(p['input_audio']['data']))
                    parts.append({'type': 'audio', 'audio': str(f)})
                elif p['type'] == 'image_url':
                    url = p['image_url']['url']
                    b64 = url.split(',', 1)[1]
                    f = TMP / f'{uuid.uuid4().hex}.png'
                    f.write_bytes(base64.b64decode(b64))
                    parts.append({'type': 'image', 'image': str(f)})
        conv.append({'role': m['role'], 'content': parts})
    return conv


def complete(model, processor, body):
    conv = to_conversation(body['messages'])
    text = processor.apply_chat_template(conv, add_generation_prompt=True, tokenize=False)
    audios, images, videos = process_mm_info(conv, use_audio_in_video=False)
    inputs = processor(text=text, audio=audios, images=images, videos=videos, return_tensors='pt',
                       padding=True, use_audio_in_video=False).to(model.device).to(model.dtype)
    t0 = time.time()
    with torch.no_grad():
        out = model.generate(**inputs, use_audio_in_video=False, generation_mode="text",
                             thinker_max_new_tokens=int(body.get('max_tokens', 768)))
    gen_s = time.time() - t0
    seq = out[0] if not isinstance(out, tuple) else out[0][0]
    new = seq[inputs['input_ids'].shape[1]:]
    answer = processor.decode(new, skip_special_tokens=True)
    return {
        'id': 'chatcmpl-' + uuid.uuid4().hex[:12],
        'object': 'chat.completion',
        'model': MODEL_ID,
        'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': answer}, 'finish_reason': 'stop'}],
        'usage': {'prompt_tokens': int(inputs['input_ids'].shape[1]), 'completion_tokens': int(new.shape[0]),
                  'total_tokens': int(inputs['input_ids'].shape[1] + new.shape[0])},
        'timing': {'generate_s': round(gen_s, 3)},
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=8765)
    ap.add_argument('--device', default='mps' if torch.backends.mps.is_available() else 'cpu')
    args = ap.parse_args()
    model, processor = load(args.device)

    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            self._send(200, {'object': 'list', 'data': [{'id': MODEL_ID, 'object': 'model'}]})

        def do_POST(self):
            try:
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                with LOCK:
                    res = complete(model, processor, body)
                self._send(200, res)
            except Exception as e:  # noqa: BLE001
                self._send(500, {'error': {'message': repr(e)}})

        def _send(self, code, obj):
            data = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *a):
            pass

    print(f'listening on http://127.0.0.1:{args.port}', flush=True)
    ThreadingHTTPServer(('127.0.0.1', args.port), H).serve_forever()


if __name__ == '__main__':
    main()
