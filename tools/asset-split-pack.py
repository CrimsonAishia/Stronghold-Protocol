#!/usr/bin/env python3
"""Build independently importable ZIP parts from a prepared public asset tree."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import sys
from urllib.parse import quote, urlparse
import zipfile


PART_LIMIT = 95_000_000


def groups(root):
    result = {}
    for directory in ('assets', 'fonts'):
        parent = root / 'public' / directory
        if not parent.is_dir():
            continue
        for file in sorted(parent.rglob('*')):
            if file.is_symlink():
                raise ValueError(f'Symlink is not supported: {file}')
            if not file.is_file():
                continue
            relative = file.relative_to(root).as_posix()
            if '/spine/' in relative:
                key = str(file.parent.relative_to(root)).replace('\\', '/')
            else:
                key = relative
            result.setdefault(key, []).append((file, relative))
    return result


def build(root, output, base_url, version):
    root = Path(root).resolve(strict=True)
    output = Path(output).resolve()
    parsed = urlparse(base_url)
    if parsed.scheme != 'https' or not parsed.netloc or parsed.query or parsed.fragment:
        raise ValueError('base URL must be an HTTPS directory URL')
    if output == root or root in output.parents:
        raise ValueError('output must be outside the prepared asset tree')
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise FileExistsError('output directory must be empty')
    asset_groups = groups(root)
    if not asset_groups:
        raise ValueError('no files found under public/assets or public/fonts')
    planned = []
    current = []
    size = 0
    for files in asset_groups.values():
        # Stored ZIP entries and generous per-entry overhead bound the resulting size.
        group_size = sum(file.stat().st_size + 1024 + len(name.encode('utf-8')) * 2 for file, name in files)
        if group_size > PART_LIMIT:
            raise ValueError(f'asset group exceeds the part limit: {files[0][1]}')
        if current and size + group_size > PART_LIMIT:
            planned.append(current)
            current, size = [], 0
        current.extend(files)
        size += group_size
    if current:
        planned.append(current)
    manifest = {'schemaVersion': 1, 'version': version, 'parts': []}
    for index, files in enumerate(planned, 1):
        name = f'assets-{index:03}.zip'
        destination = output / name
        with zipfile.ZipFile(destination, 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as archive:
            for file, relative in files:
                info = zipfile.ZipInfo(relative, (2020, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                with file.open('rb') as source, archive.open(info, 'w', force_zip64=True) as target:
                    shutil.copyfileobj(source, target, 1024 * 1024)
        data_size = destination.stat().st_size
        if data_size > PART_LIMIT:
            raise ValueError(f'part exceeds the limit: {name}')
        digest = hashlib.sha256()
        with destination.open('rb') as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(chunk)
        digest_hex = digest.hexdigest()
        manifest['parts'].append({
            'id': f'{index:03}', 'url': base_url.rstrip('/') + '/' + quote(name) + f'?sha256={digest_hex}',
            'bytes': data_size, 'sha256': digest_hex,
        })
        print(f'{name}: {data_size} bytes', flush=True)
    metadata = []
    for name in ('assets.json', 'local-assets.json', 'local-fx.json'):
        source = root / 'data' / name
        if not source.is_file():
            continue
        destination = output / name
        shutil.copyfile(source, destination)
        meta_sha = hashlib.sha256(destination.read_bytes()).hexdigest()
        metadata.append({'name': name, 'bytes': destination.stat().st_size,
                         'sha256': meta_sha,
                         'url': base_url.rstrip('/') + '/' + quote(name) + f'?sha256={meta_sha}'})
    if metadata:
        manifest['metadata'] = metadata
    (output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
    return manifest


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
    parser.add_argument('root', help='prepared directory containing public/assets and public/fonts')
    parser.add_argument('output', help='empty directory outside the prepared tree')
    parser.add_argument('--base-url', required=True, help='HTTPS URL of the release attachment directory')
    parser.add_argument('--version', required=True, help='asset version')
    args = parser.parse_args()
    build(args.root, args.output, args.base_url, args.version)
