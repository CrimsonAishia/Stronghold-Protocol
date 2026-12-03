#!/usr/bin/env python3
"""Publish prepared asset parts to a Gitee release."""

import argparse
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import sys
import tempfile
import time
from urllib.parse import quote, unquote, urlsplit
import zipfile

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry


API = 'https://gitee.com/api/v5'
OWNER = 'CrimsonAishia'
REPO = 'stronghold-protocol'
MAX_PART_BYTES = 95_000_000
MAX_TOTAL_BYTES = 1_000_000_000
ASSET_TAG_RE = re.compile(r'^assets-v[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$')
SHA256_RE = re.compile(r'^[a-f0-9]{64}$')
ROOT = Path(__file__).resolve().parents[1]


def configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            try:
                stream.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass


def is_asset_release_tag(tag):
    return isinstance(tag, str) and len(tag) <= 100 and bool(ASSET_TAG_RE.fullmatch(tag))


def default_source():
    version = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']
    return ROOT / '资源' / f'Stronghold-Protocol-v{version}.zip'


def load_tool(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), ROOT / 'tools' / f'{name}.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def build_full_zip(stage, destination):
    destination = Path(destination).resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(destination, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as archive:
        for file in sorted(stage.rglob('*')):
            if file.is_file():
                archive.write(file, arcname=file.relative_to(stage).as_posix())
    return destination


def build_parts(source, workspace, tag=None, full_zip=False):
    source = Path(source).resolve(strict=True)
    with zipfile.ZipFile(source) as archive:
        version = json.loads(archive.read('Stronghold-Protocol/package.json'))['version']
    if not isinstance(version, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,79}', version):
        raise ValueError('invalid source package version')
    tag = tag or f'assets-v{version}'
    if not is_asset_release_tag(tag):
        raise ValueError(f'invalid release tag (expected assets-v<version>): {tag}')
    workspace = Path(workspace).resolve()
    workspace.mkdir(parents=True, exist_ok=True)
    if any(workspace.iterdir()):
        raise FileExistsError(f'workspace must be empty: {workspace}')
    stage = workspace / 'prepared'
    parts = workspace / 'parts'
    print(f'正在处理 {source}', flush=True)
    load_tool('prepare-release-assets').build(source, stage)
    if full_zip:
        full_zip_path = workspace / f'Stronghold-Protocol-v{version}-offline-assets.zip'
        build_full_zip(stage, full_zip_path)
        print(f'已生成完整离线安装包：{full_zip_path} ({full_zip_path.stat().st_size} 字节)', flush=True)
    base_url = f'https://gitee.com/{OWNER}/{REPO}/releases/download/{quote(tag, safe="")}'
    load_tool('asset-split-pack').build(stage, parts, base_url, version)
    return parts, tag


def read_token():
    token = os.environ.get('GITEE_TOKEN') or os.environ.get('GITEE_ACCESS_TOKEN')
    if token and token.strip():
        return token.strip()
    raise ValueError('Gitee token not found in environment (GITEE_TOKEN or GITEE_ACCESS_TOKEN)')


def digest_file(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def serialize_manifest(manifest):
    return (json.dumps(manifest, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def total_upload_bytes(manifest):
    parts_bytes = sum(part['bytes'] for part in manifest['parts'])
    metadata_bytes = sum(item['bytes'] for item in manifest.get('metadata', []))
    return parts_bytes + metadata_bytes + len(serialize_manifest(manifest))


def validate_asset_inventory(directory, manifest, documents):
    files = {}
    for part in manifest['parts']:
        name = f"assets-{part['id']}.zip"
        try:
            with zipfile.ZipFile(directory / name) as archive:
                for entry in archive.infolist():
                    if entry.is_dir():
                        continue
                    rel = entry.filename
                    parts = PurePosixPath(rel).parts
                    if (chr(92) in rel or ':' in rel or '..' in parts
                            or not rel.startswith(('public/assets/', 'public/fonts/'))
                            or str(PurePosixPath(rel)) != rel
                            or (entry.external_attr >> 16) & 0o170000 == 0o120000):
                        raise ValueError(f'unsafe packaged asset: {rel}')
                    if rel in files:
                        raise ValueError(f'duplicate packaged asset: {rel}')
                    files[rel] = entry.file_size
        except (zipfile.BadZipFile, EOFError) as error:
            raise ValueError(f'invalid asset ZIP: {name}') from error
    if not files:
        raise ValueError('asset ZIPs contain no files')
    required = {'assets.json'}
    if any(p.startswith('public/assets/local/fx/') for p in files):
        required.add('local-fx.json')
    if any(p.startswith('public/assets/local/') and not p.startswith('public/assets/local/fx/') for p in files):
        required.add('local-assets.json')
    missing_metadata = sorted(required - documents.keys())
    if missing_metadata:
        raise ValueError(f'missing required metadata: {missing_metadata}')
    for name, doc in documents.items():
        if not isinstance(doc, dict):
            raise ValueError(f'invalid metadata object: {name}')
        if name != 'assets.json' and (not isinstance(doc.get('groups'), dict) or (name in required and not doc['groups'])):
            raise ValueError(f'invalid metadata groups: {name}')
    referenced = set()

    def visit(value):
        if isinstance(value, str) and value.startswith(('/assets/', '/fonts/')):
            rel = 'public' + unquote(urlsplit(value).path)
            parts = PurePosixPath(rel).parts
            if (chr(92) in rel or ':' in rel or '..' in parts or str(PurePosixPath(rel)) != rel):
                raise ValueError(f'unsafe asset path: {value}')
            referenced.add(rel)
        elif isinstance(value, list):
            for child in value:
                visit(child)
        elif isinstance(value, dict):
            skeleton = value.get('skel')
            if isinstance(skeleton, str) and skeleton.endswith('.skel') and not value.get('textures'):
                visit(skeleton[:-5] + '.png')
            for child in value.values():
                visit(child)

    for doc in documents.values():
        visit(doc)
    missing = sorted(rel for rel in referenced if not files.get(rel))
    if missing:
        raise ValueError(f'missing packaged assets ({len(missing)}): {missing[:5]}')


def validate_local_release(directory, tag, manifest, max_total_bytes=MAX_TOTAL_BYTES):
    if not is_asset_release_tag(tag):
        raise ValueError(f'invalid release tag (expected assets-v<version>): {tag}')
    if not isinstance(max_total_bytes, int) or isinstance(max_total_bytes, bool) or max_total_bytes < 1:
        raise ValueError('invalid max_total_bytes')
    directory = Path(directory).resolve(strict=True)
    if not isinstance(manifest, dict) or manifest.get('schemaVersion') != 1 or not isinstance(manifest.get('parts'), list) or not manifest['parts']:
        raise ValueError('invalid asset manifest')
    version = manifest.get('version')
    if not isinstance(version, str) or tag != f'assets-v{version}':
        raise ValueError('release tag must match manifest version')
    names = set()
    for part in manifest['parts']:
        if not isinstance(part, dict):
            raise ValueError('invalid asset part')
        part_id = part.get('id')
        if not isinstance(part_id, str) or not re.fullmatch(r'[0-9]{3,}', part_id):
            raise ValueError('invalid part ID')
        name = f'assets-{part_id}.zip'
        if name in names:
            raise ValueError('duplicate part ID')
        names.add(name)
        sha = part.get('sha256')
        if not isinstance(sha, str) or not SHA256_RE.fullmatch(sha.lower()):
            raise ValueError(f'invalid part SHA-256: {name}')
        sha = sha.lower()
        path = directory / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f'missing part: {name}')
        size = path.stat().st_size
        expected_bytes = part.get('bytes')
        if not isinstance(expected_bytes, int) or isinstance(expected_bytes, bool) or size < 1 or size > MAX_PART_BYTES or size != expected_bytes or digest_file(path) != sha:
            raise ValueError(f'part size or SHA-256 mismatch: {name}')
        part['sha256'] = sha
        part['url'] = f'https://gitee.com/{OWNER}/{REPO}/releases/download/{quote(tag, safe="")}/{name}?sha256={sha}'
    metadata = manifest.get('metadata', [])
    documents = {}
    if not isinstance(metadata, list):
        raise ValueError('invalid metadata list')
    for item in metadata:
        if not isinstance(item, dict):
            raise ValueError('invalid metadata entry')
        name = item.get('name')
        if name not in ('assets.json', 'local-assets.json', 'local-fx.json') or name in names:
            raise ValueError('invalid metadata filename')
        names.add(name)
        sha = item.get('sha256')
        if not isinstance(sha, str) or not SHA256_RE.fullmatch(sha.lower()):
            raise ValueError(f'invalid metadata SHA-256: {name}')
        sha = sha.lower()
        path = directory / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f'missing metadata: {name}')
        size = path.stat().st_size
        expected_bytes = item.get('bytes')
        if not isinstance(expected_bytes, int) or isinstance(expected_bytes, bool) or size < 1 or size != expected_bytes or digest_file(path) != sha:
            raise ValueError(f'metadata size or SHA-256 mismatch: {name}')
        try:
            documents[name] = json.loads(path.read_text(encoding='utf-8-sig'))
        except (ValueError, UnicodeError) as error:
            raise ValueError(f'invalid metadata JSON: {name}') from error
        item['sha256'] = sha
        item['url'] = f'https://gitee.com/{OWNER}/{REPO}/releases/download/{quote(tag, safe="")}/{name}?sha256={sha}'
    total_bytes = total_upload_bytes(manifest)
    if total_bytes > max_total_bytes:
        raise ValueError(f'total upload size ({total_bytes} bytes) exceeds limit ({max_total_bytes} bytes)')
    validate_asset_inventory(directory, manifest, documents)
    return manifest


def prepare(directory, tag, max_total_bytes=MAX_TOTAL_BYTES):
    if not is_asset_release_tag(tag):
        raise ValueError(f'invalid release tag (expected assets-v<version>): {tag}')
    directory = Path(directory).resolve(strict=True)
    manifest_path = directory / 'manifest.json'
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError('missing manifest.json')
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    return validate_local_release(directory, tag, manifest, max_total_bytes=max_total_bytes)


def response_json(response, statuses):
    if response.status_code not in statuses:
        detail = ''
        try:
            detail = f': {response.text}'
        except Exception:
            pass
        raise RuntimeError(f'Gitee API returned HTTP {response.status_code}{detail}')
    try:
        return response.json()
    except Exception:
        return None


def make_session(token=None):
    session = requests.Session()
    if token:
        session.headers.update({'Authorization': f'token {token}'})
    retries = Retry(
        total=5,
        backoff_factor=2,
        status_forcelist=[429, 500, 502, 503, 504],
        raise_on_status=False,
    )
    adapter = HTTPAdapter(max_retries=retries, pool_connections=10, pool_maxsize=10)
    session.mount('https://', adapter)
    session.mount('http://', adapter)
    return session


def remote_digest(session, url):
    with session.get(url, stream=True, timeout=(30, 300)) as response:
        if response.status_code != 200:
            raise RuntimeError(f'Gitee attachment download returned HTTP {response.status_code}')
        digest = hashlib.sha256()
        for chunk in response.iter_content(1024 * 1024):
            if chunk:
                digest.update(chunk)
        return digest.hexdigest()


class SocketProgressStream(io.BytesIO):
    def __init__(self, data, label='上传中'):
        super().__init__(data)
        self.total = len(data)
        self.sent = 0
        self.t0 = time.time()
        self.last_print = 0
        self.label = label

    def read(self, size=-1):
        chunk = super().read(size)
        if chunk:
            self.sent += len(chunk)
            now = time.time()
            if now - self.last_print > 0.3 or self.sent >= self.total:
                self.last_print = now
                elapsed = max(0.01, now - self.t0)
                speed = (self.sent / (1024 * 1024)) / elapsed
                pct = min(100.0, self.sent / self.total * 100)
                cur_mb = self.sent / (1024 * 1024)
                tot_mb = self.total / (1024 * 1024)
                sys.stdout.write(f'\r  {self.label}: {pct:5.1f}% ({cur_mb:.1f}/{tot_mb:.1f} MB, {speed:.2f} MB/s)   ')
                sys.stdout.flush()
        return chunk


def upload_file_with_retry(session, endpoint, name, stream_or_bytes, content_type, total_size=None, max_attempts=3):
    last_err = None
    for attempt in range(1, max_attempts + 1):
        try:
            if hasattr(stream_or_bytes, 'seek'):
                stream_or_bytes.seek(0)
            data_bytes = stream_or_bytes.read() if hasattr(stream_or_bytes, 'read') else stream_or_bytes
            is_large = len(data_bytes) > 1024 * 1024
            if hasattr(session, 'prepare_request') and hasattr(session, 'send') and is_large:
                req = requests.Request('POST', endpoint, files={'file': (name, data_bytes, content_type)})
                prep = session.prepare_request(req)
                prep.body = SocketProgressStream(prep.body, label=f'上传 {name}')
                res = response_json(session.send(prep, timeout=900), (201,))
                sys.stdout.write('\n')
                sys.stdout.flush()
            else:
                files = {'file': (name, data_bytes, content_type)}
                res = response_json(session.post(endpoint, files=files, timeout=900), (201,))
            return res
        except Exception as error:
            if total_size and total_size > 1024 * 1024:
                sys.stdout.write('\n')
                sys.stdout.flush()
            last_err = error
            if attempt < max_attempts:
                print(f'上传 {name} 遇到网络异常 ({type(error).__name__}: {error})，正在进行第 {attempt} 次重试...', flush=True)
                time.sleep(3 * attempt)
            else:
                raise last_err


def header_total_pages(response):
    headers = getattr(response, 'headers', None)
    if not headers:
        return None
    for key in ('total_page', 'Total-Page', 'x-total-page', 'X-Total-Page', 'x-total-pages', 'X-Total-Pages'):
        raw = headers.get(key)
        if raw is not None:
            try:
                value = int(str(raw).strip())
                if value >= 1:
                    return value
            except ValueError:
                pass
    return None


def collect_all_releases(session, base, per_page=100):
    collected = []
    seen_ids = set()
    for page in range(1, 1001):
        resp = session.get(base, params={'page': page, 'per_page': per_page}, timeout=(30, 90))
        items = response_json(resp, (200,))
        if not isinstance(items, list):
            raise RuntimeError('invalid Gitee releases response')
        added = 0
        for item in items:
            if not isinstance(item, dict) or not isinstance(item.get('id'), int) or not isinstance(item.get('tag_name'), str):
                raise RuntimeError('invalid Gitee release entry')
            rel_id = item['id']
            if rel_id not in seen_ids:
                seen_ids.add(rel_id)
                collected.append(item)
                added += 1
        total_pages = header_total_pages(resp)
        if not items:
            if total_pages is None or (page == 1 and total_pages == 1):
                return collected
            raise RuntimeError('incomplete Gitee releases pagination')
        if added == 0:
            raise RuntimeError('incomplete Gitee releases pagination')
        if total_pages is not None and page >= total_pages:
            return collected
    raise RuntimeError('Gitee releases pagination limit exceeded')


def list_attachments(session, endpoint, per_page=100):
    collected = []
    seen_names = set()
    for page in range(1, 1001):
        resp = session.get(endpoint, params={'page': page, 'per_page': per_page}, timeout=(30, 90))
        items = response_json(resp, (200,))
        if not isinstance(items, list):
            raise RuntimeError('invalid Gitee attachment response')
        added = 0
        for item in items:
            if not isinstance(item, dict) or not isinstance(item.get('name'), str):
                raise RuntimeError('invalid Gitee attachment entry')
            name = item['name']
            if name not in seen_names:
                seen_names.add(name)
                collected.append(item)
                added += 1
        total_pages = header_total_pages(resp)
        if not items:
            if total_pages is None or (page == 1 and total_pages == 1):
                return collected
            raise RuntimeError('incomplete Gitee attachments pagination')
        if added == 0:
            raise RuntimeError('incomplete Gitee attachments pagination')
        if total_pages is not None and page >= total_pages:
            return collected
    raise RuntimeError('Gitee attachments pagination limit exceeded')


def delete_release(session, base, release):
    rel_tag = release.get('tag_name')
    rel_id = release.get('id')
    if not is_asset_release_tag(rel_tag) or not isinstance(rel_id, int):
        raise ValueError(f'refusing to delete non-asset release: {rel_tag!r}')
    print(f'正在删除旧素材 Release: {rel_tag} (id={rel_id})...', flush=True)
    resp = session.delete(f'{base}/{rel_id}', timeout=(30, 90))
    response_json(resp, (200, 204))


def inspect_target_release(session, base, release, tag, expected_files, manifest_sha):
    release_id = release['id']
    endpoint = f'{base}/{release_id}/attach_files'
    attachments = list_attachments(session, endpoint)
    existing = {item['name']: item for item in attachments}
    allowed_names = set(expected_files) | {'manifest.json'}
    if any(name not in allowed_names for name in existing):
        return 'replace', set()
    if 'manifest.json' in existing and not all(name in existing for name in expected_files):
        return 'replace', set()
    for name, item in existing.items():
        expected_sha = manifest_sha if name == 'manifest.json' else expected_files[name]
        dl_url = item.get('browser_download_url')
        if not isinstance(dl_url, str) or not dl_url:
            dl_url = f'https://gitee.com/{OWNER}/{REPO}/releases/download/{quote(tag, safe="")}/{name}'
        if remote_digest(session, dl_url) != expected_sha:
            return 'replace', set()
    if 'manifest.json' in existing and all(name in existing for name in expected_files):
        return 'identical', set(existing)
    return 'resume', set(existing)


def publish(directory, tag, manifest, token, target='master', session=None, max_total_bytes=MAX_TOTAL_BYTES, per_page=100):
    directory = Path(directory)
    validate_local_release(directory, tag, manifest, max_total_bytes=max_total_bytes)
    if not isinstance(token, str) or not token.strip():
        raise ValueError('Gitee token is required')
    session = session or make_session(token)
    if 'Authorization' not in session.headers:
        session.headers.update({'Authorization': f'token {token}'})
    base = f'{API}/repos/{OWNER}/{REPO}/releases'

    all_releases = collect_all_releases(session, base, per_page=per_page)
    asset_releases = [item for item in all_releases if is_asset_release_tag(item.get('tag_name'))]
    target_matches = [item for item in asset_releases if item.get('tag_name') == tag]
    other_asset_releases = [item for item in asset_releases if item.get('tag_name') != tag]

    uploads = [(f"assets-{part['id']}.zip", part, 'application/zip') for part in manifest['parts']]
    uploads.extend((item['name'], item, 'application/json') for item in manifest.get('metadata', []))
    expected_files = {name: entry['sha256'] for name, entry, _ in uploads}
    manifest_bytes = serialize_manifest(manifest)
    manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()

    if target_matches:
        target_release = target_matches[0]
        extra_targets = target_matches[1:]
        target_status, existing_names = inspect_target_release(
            session, base, target_release, tag, expected_files, manifest_sha
        )
    else:
        target_release = None
        extra_targets = []
        target_status, existing_names = 'create', set()

    to_delete = list(other_asset_releases) + list(extra_targets)
    if target_status == 'replace' and target_release is not None:
        to_delete.append(target_release)

    for rel in to_delete:
        delete_release(session, base, rel)

    if target_status == 'identical':
        print(f'目标 Release {tag} 已完全一致，跳过上传。', flush=True)
        return target_release['id']

    if target_status in ('create', 'replace'):
        print(f'正在创建 Gitee Release: {tag}...', flush=True)
        create_resp = session.post(base, data={
            'access_token': token,
            'tag_name': tag,
            'target_commitish': target,
            'name': f'素材包 {tag}',
            'body': '简体中文界面与中日语音素材包。',
            'draft': 'false',
            'prerelease': 'false',
        }, timeout=(30, 120))
        release = response_json(create_resp, (200, 201))
        if not isinstance(release, dict) or not isinstance(release.get('id'), int):
            raise ValueError(f'创建 Gitee Release 失败: {getattr(create_resp, "text", "")}')
        release_id = release['id']
        uploaded_names = set()
    else:
        release_id = target_release['id']
        uploaded_names = existing_names
        print(f'正在续传目标 Gitee Release: {tag} (id={release_id})...', flush=True)

    endpoint = f'{base}/{release_id}/attach_files'
    total_uploads = len(uploads)
    for idx, (name, part, content_type) in enumerate(uploads, 1):
        if name in uploaded_names:
            print(f'[{idx}/{total_uploads}] 已验证 {name}', flush=True)
            continue
        file_path = directory / name
        size_mb = file_path.stat().st_size / (1024 * 1024) if file_path.is_file() else 0
        print(f'[{idx}/{total_uploads}] 正在上传 {name} ({size_mb:.1f} MB)...', flush=True)
        with file_path.open('rb') as stream:
            upload_file_with_retry(session, endpoint, name, stream, content_type, total_size=file_path.stat().st_size)
        print(f'[{idx}/{total_uploads}] ✓ 已上传 {name}', flush=True)

    print('正在上传 manifest.json...', flush=True)
    upload_file_with_retry(session, endpoint, 'manifest.json', manifest_bytes, 'application/json')
    print('✓ 已上传 manifest.json', flush=True)
    return release_id


def format_local_plan(directory, tag, manifest, max_total_bytes):
    parts_bytes = sum(p['bytes'] for p in manifest['parts'])
    meta = manifest.get('metadata', [])
    meta_bytes = sum(m['bytes'] for m in meta)
    manifest_len = len(serialize_manifest(manifest))
    total = parts_bytes + meta_bytes + manifest_len
    return (
        f"计划目标 Tag：{tag}\n"
        f"程序/素材版本：{manifest.get('version', '')}\n"
        f"本地目录：{directory}\n"
        f"分包数量：{len(manifest['parts'])}（{parts_bytes} 字节）\n"
        f"元数据文件：{len(meta)}（{meta_bytes} 字节）\n"
        "包内引用与必需清单校验通过\n"
        f"清单大小：{manifest_len} 字节\n"
        f"总上传大小：{total} / {max_total_bytes} 字节"
    )


def format_publish_command(directory, tag, target, max_total_bytes):
    args = [sys.executable, str(Path(__file__).resolve()), str(Path(directory).resolve()),
            '--tag', tag, '--publish']
    if target != 'master':
        args.extend(['--target', target])
    if max_total_bytes != MAX_TOTAL_BYTES:
        args.extend(['--max-total-bytes', str(max_total_bytes)])
    if os.name == 'nt':
        return '& ' + ' '.join("'" + arg.replace("'", "''") + "'" for arg in args)
    return shlex.join(args)


if __name__ == '__main__':
    configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', nargs='?', help='existing directory created by asset-split-pack.py')
    parser.add_argument('--source', help='original complete release ZIP')
    parser.add_argument('--work-dir', help='empty working directory for one-click preparation')
    parser.add_argument('--tag', help='Gitee release tag, defaults to assets-v<source version>')
    parser.add_argument('--target', default='master', help='Gitee branch or commit for a new tag')
    parser.add_argument('--max-total-bytes', type=int, default=MAX_TOTAL_BYTES, help='max total upload bytes including manifest.json')
    parser.add_argument('--publish', action='store_true', help='delete old asset releases, create/update target release, and upload parts')
    parser.add_argument('--dry-run', action='store_true', help='prepare, validate, and show local plan without reading token or network access')
    parser.add_argument('--full-zip', action='store_true', help='also build a single complete offline assets ZIP in the workspace')
    args = parser.parse_args()
    try:
        if args.directory:
            if not args.tag:
                parser.error('--tag is required when publishing an existing parts directory')
            directory, tag = Path(args.directory), args.tag
        else:
            workspace = args.work_dir or tempfile.mkdtemp(prefix='stronghold-asset-release-')
            directory, tag = build_parts(args.source or default_source(), workspace, args.tag, full_zip=args.full_zip)
            print(f'本地输出目录：{directory}', flush=True)
        manifest = prepare(directory, tag, max_total_bytes=args.max_total_bytes)
        print(format_local_plan(directory, tag, manifest, args.max_total_bytes), flush=True)
        if args.publish and not args.dry_run:
            publish(directory, tag, manifest, read_token(), args.target, max_total_bytes=args.max_total_bytes)
        else:
            print('校验完成（未读取 token，未连接网络）。', flush=True)
            print('无需重新打包。直接复制以下命令发布已有分包（会先清理旧素材 Release）：', flush=True)
            print(format_publish_command(directory, tag, args.target, args.max_total_bytes), flush=True)
    except (OSError, ValueError, SyntaxError, RuntimeError, requests.RequestException) as error:
        if isinstance(error, requests.RequestException):
            print(f'发布失败：网络请求异常 ({type(error).__name__}): {error}')
        else:
            print(f'发布失败：{error}')
        raise SystemExit(1) from None
