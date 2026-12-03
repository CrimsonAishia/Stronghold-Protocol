#!/usr/bin/env python3
"""Extract and losslessly optimise the Chinese/Japanese asset profile."""

import argparse
import io
import json
import os
from pathlib import Path, PurePosixPath
import subprocess
import sys
from urllib.parse import unquote, urlsplit
import zipfile
import zlib

from PIL import Image


MANIFESTS = ('assets.json', 'local-assets.json', 'local-fx.json')
OMITTED_VOICES = ('public/assets/audio/voice/en/', 'public/assets/audio/voice/kr/', 'public/assets/audio/voice/native/')


def optimise_png(data):
    with Image.open(io.BytesIO(data)) as image:
        if image.format != 'PNG' or getattr(image, 'is_animated', False):
            return data
        if image.mode not in ('RGBA', 'RGB', 'P', 'L', 'LA') or image.info:
            return data
        original = image.convert('RGBA')
        result = io.BytesIO()
        image.save(result, format='PNG', optimize=True)
        candidate = result.getvalue()
        def zip_size(payload):
            compressor = zlib.compressobj(6, zlib.DEFLATED, -15)
            return len(compressor.compress(payload) + compressor.flush())

        if len(candidate) >= len(data) or zip_size(candidate) >= zip_size(data):
            return data
        with Image.open(io.BytesIO(candidate)) as decoded:
            if decoded.size != original.size or decoded.convert('RGBA').tobytes() != original.tobytes():
                raise ValueError('PNG pixel verification failed')
        return candidate


def content_hash(body):
    script = "const c=require('node:crypto');let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>process.stdout.write(c.createHash('sha1').update(JSON.stringify(JSON.parse(s))).digest('hex').slice(0,12)))"
    result = subprocess.run(['node', '-e', script], input=json.dumps(body, ensure_ascii=False), text=True,
                            capture_output=True, check=True, timeout=60)
    return result.stdout


def validate_manifests(output, manifests):
    missing = []
    checked = set()

    def check(url):
        if not isinstance(url, str) or not url.startswith(('/assets/', '/fonts/')):
            return
        path = unquote(urlsplit(url).path)
        parts = PurePosixPath(path).parts[1:]
        if not parts or any(part in ('', '.', '..') or '\\' in part or ':' in part for part in parts):
            raise ValueError(f'unsafe manifest path: {url}')
        if path in checked:
            return
        checked.add(path)
        candidate = output.joinpath('public', *parts)
        if not candidate.is_file() or not candidate.stat().st_size:
            missing.append(url)

    def visit(value):
        if isinstance(value, str):
            check(value)
        elif isinstance(value, list):
            for child in value:
                visit(child)
        elif isinstance(value, dict):
            skeleton = value.get('skel')
            if isinstance(skeleton, str) and skeleton.endswith('.skel') and not value.get('textures'):
                check(skeleton[:-5] + '.png')
            for child in value.values():
                visit(child)

    for manifest in manifests.values():
        visit(manifest)
    if missing:
        raise ValueError(f'{len(missing)} manifest files are missing: {missing[:5]}')
    return len(checked)


def build(source, output):
    source = Path(source).resolve(strict=True)
    output = Path(output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise FileExistsError(f'output directory must be empty: {output}')
    manifests = {}
    stats = {'files': 0, 'optimised': 0, 'png_original_bytes': 0, 'png_output_bytes': 0,
             'voice_files_omitted': 0, 'voice_bytes_omitted': 0, 'downloaded_png_bytes_saved': 0}
    with zipfile.ZipFile(source) as archive:
        entries = archive.infolist()
        names = {entry.filename for entry in entries}
        if len(names) != len(entries):
            raise ValueError('source ZIP contains duplicate paths')
        for index, info in enumerate(entries):
            path = PurePosixPath(info.filename)
            if not path.parts or path.parts[0] != 'Stronghold-Protocol' or info.is_dir():
                continue
            if '..' in path.parts or '\\' in info.filename or any(':' in part for part in path.parts):
                raise ValueError(f'unsafe archive path: {info.filename}')
            relative = PurePosixPath(*path.parts[1:])
            rel = relative.as_posix()
            if rel in [f'data/{name}' for name in MANIFESTS]:
                manifests[relative.name] = json.loads(archive.read(info))
                continue
            if not (rel.startswith('public/assets/') or rel.startswith('public/fonts/')):
                continue
            if rel.startswith(OMITTED_VOICES):
                stats['voice_files_omitted'] += 1
                stats['voice_bytes_omitted'] += info.file_size
                continue
            if rel.startswith('public/assets/local/guide/') and rel.endswith('.png') and str(path.with_suffix('.webp')) in names:
                continue
            data = archive.read(info)
            if rel.lower().endswith('.png'):
                optimised = optimise_png(data)
                if len(optimised) < len(data):
                    stats['optimised'] += 1
                    stats['png_original_bytes'] += len(data)
                    stats['png_output_bytes'] += len(optimised)
                    if not rel.startswith('public/assets/local/'):
                        stats['downloaded_png_bytes_saved'] += len(data) - len(optimised)
                    data = optimised
            destination = output.joinpath(*relative.parts)
            destination.parent.mkdir(parents=True, exist_ok=True)
            with destination.open('xb') as stream:
                stream.write(data)
            stats['files'] += 1
            if stats['files'] % 1000 == 0:
                print(f"素材处理进度 {stats['files']} 个文件", flush=True)
    if 'assets.json' not in manifests:
        raise ValueError('source ZIP has no data/assets.json')
    assets = manifests['assets.json']
    if not isinstance(assets.get('audio'), dict):
        raise ValueError('invalid audio manifest')
    for key in ('voiceEn', 'voiceKr', 'voiceNative', 'voiceNativeLangType'):
        assets['audio'].pop(key, None)
    body = {key: value for key, value in assets.items() if key not in ('version', 'hash', 'generator', 'stats')}
    assets['hash'] = content_hash(body)
    if isinstance(assets.get('stats'), dict):
        for key in ('voiceEnChars', 'voiceKrChars', 'voiceNativeChars'):
            assets['stats'].pop(key, None)
        if isinstance(assets['stats'].get('files'), int):
            assets['stats']['files'] -= stats['voice_files_omitted']
        if isinstance(assets['stats'].get('bytes'), int):
            assets['stats']['bytes'] -= stats['voice_bytes_omitted'] + stats['downloaded_png_bytes_saved']
    stats['manifest_files_checked'] = validate_manifests(output, manifests)
    data_dir = output / 'data'
    data_dir.mkdir()
    for name, manifest in manifests.items():
        (data_dir / name).write_text(json.dumps(manifest, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')
    (output / 'build-report.json').write_text(json.dumps(stats, indent=2) + '\n', encoding='utf-8')
    return stats


def configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            try:
                stream.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass


if __name__ == '__main__':
    configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', help='release ZIP containing Stronghold-Protocol package')
    parser.add_argument('output', help='output directory for prepared assets')
    args = parser.parse_args()
    try:
        stats = build(args.source, args.output)
        print(f"素材预处理完成：已处理 {stats['files']} 个文件，优化 {stats['optimised']} 个 PNG，排除 {stats['voice_files_omitted']} 个非中日语音文件。")
    except Exception as error:
        print(f'预处理失败：{error}')
        raise SystemExit(1) from None
