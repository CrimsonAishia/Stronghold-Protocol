import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urlparse
import zipfile

from PIL import Image


spec = importlib.util.spec_from_file_location('publish_assets', Path(__file__).parents[1] / 'tools/publish-assets.py')
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)


class Response:
    def __init__(self, status, data=None, content=b'', headers=None):
        self.status_code = status
        self.data = data
        self.content = content
        self.headers = headers or {}
        self.text = json.dumps(data) if data is not None else content.decode('utf-8', errors='replace')

    def json(self):
        return self.data

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def iter_content(self, size):
        yield self.content


class FakeGiteeSession:
    def __init__(self, releases=None, per_page=100, fail_list=False, fail_delete_tags=None, fail_attach=False, fail_upload_names=None):
        self.headers = {}
        self.releases = list(releases or [])
        self.per_page = per_page
        self.fail_list = fail_list
        self.fail_delete_tags = set(fail_delete_tags or ())
        self.fail_attach = fail_attach
        self.fail_upload_names = set(fail_upload_names or ())
        self.next_id = max((r['id'] for r in self.releases), default=100) + 1
        self.calls = []
        self.deleted_tags = []
        self.uploaded_order = []

    def _find_release(self, release_id):
        for rel in self.releases:
            if rel['id'] == release_id:
                return rel
        return None

    def get(self, url, params=None, **kwargs):
        params = params or {}
        self.calls.append(('GET', url, dict(params)))
        parsed = urlparse(url)
        path = parsed.path

        if path.endswith('/releases'):
            if self.fail_list:
                return Response(500, {'message': 'list error'})
            page = int(params.get('page', 1))
            per_page = int(params.get('per_page', self.per_page))
            # Support fixed test pagination sizes even if caller passes default per_page=100
            effective_page_size = min(per_page, self.per_page)
            start = (page - 1) * effective_page_size
            chunk = self.releases[start:start + effective_page_size]
            return Response(200, [{'id': r['id'], 'tag_name': r['tag_name']} for r in chunk])

        if path.endswith('/attach_files'):
            if self.fail_attach:
                return Response(500, {'message': 'attach list error'})
            rel_id = int(path.split('/')[-2])
            rel = self._find_release(rel_id)
            if not rel:
                return Response(404)
            entries = [{'name': name} for name in rel.get('attachments', {})]
            page = int(params.get('page', 1))
            per_page = min(int(params.get('per_page', self.per_page)), self.per_page)
            start = (page - 1) * per_page
            return Response(200, entries[start:start + per_page])

        if '/releases/download/' in path:
            parts = path.split('/')
            tag = parts[-2]
            name = parts[-1]
            for rel in self.releases:
                if rel['tag_name'] == tag and name in rel.get('attachments', {}):
                    return Response(200, content=rel['attachments'][name])
            return Response(404)

        return Response(404)

    def delete(self, url, **kwargs):
        self.calls.append(('DELETE', url, {}))
        path = urlparse(url).path
        if '/git/' in path or '/tags/' in path:
            raise AssertionError(f'must never delete git tags: {url}')
        rel_id = int(path.rsplit('/', 1)[-1])
        rel = self._find_release(rel_id)
        if not rel:
            return Response(404)
        if rel['tag_name'] in self.fail_delete_tags:
            return Response(500, {'message': 'delete failed'})
        self.deleted_tags.append(rel['tag_name'])
        self.releases = [r for r in self.releases if r['id'] != rel_id]
        return Response(204)

    def post(self, url, data=None, files=None, **kwargs):
        path = urlparse(url).path
        if files is None:
            tag = data['tag_name']
            self.calls.append(('CREATE', tag, {}))
            rel_id = self.next_id
            self.next_id += 1
            self.releases.append({'id': rel_id, 'tag_name': tag, 'attachments': {}})
            return Response(201, {'id': rel_id, 'tag_name': tag})
        rel_id = int(path.split('/')[-2])
        rel = self._find_release(rel_id)
        name, content, _ = files['file']
        self.calls.append(('UPLOAD', name, {'release_id': rel_id}))
        if name in self.fail_upload_names:
            return Response(500, {'message': 'upload error'})
        raw = content.read() if hasattr(content, 'read') else content
        rel['attachments'][name] = raw
        self.uploaded_order.append(name)
        return Response(201, {'name': name})


def write_fixture_parts(directory, files=None, version='1', metadata=None):
    files = files or {'001': b'asset part'}
    parts = []
    for part_id, data in files.items():
        (directory / f'assets-{part_id}.zip').write_bytes(data)
        parts.append({
            'id': part_id,
            'bytes': len(data),
            'sha256': hashlib.sha256(data).hexdigest(),
            'url': f'https://example.org/assets-{part_id}.zip',
        })
    manifest = {'schemaVersion': 1, 'version': version, 'parts': parts}
    if metadata:
        meta_entries = []
        for name, data in metadata.items():
            (directory / name).write_bytes(data)
            meta_entries.append({
                'name': name,
                'bytes': len(data),
                'sha256': hashlib.sha256(data).hexdigest(),
                'url': f'https://example.org/{name}',
            })
        manifest['metadata'] = meta_entries
    (directory / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
    return manifest


class PublishAssetsTest(unittest.TestCase):
    def test_builds_parts_from_original_zip(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / 'source.zip'
            image = io.BytesIO()
            Image.new('RGBA', (30, 30), (5, 10, 20, 255)).save(image, format='PNG')
            assets = {'version': 1, 'hash': 'old', 'generator': 'test', 'stats': {}, 'audio': {
                'voice': {'a': '/assets/audio/voice/cn/a.mp3'},
                'voiceJp': {'a': '/assets/audio/voice/jp/a.mp3'},
                'voiceEn': {'a': '/assets/audio/voice/en/a.mp3'},
            }, 'ui': {'icon': '/assets/ui/icon.png'}}
            with zipfile.ZipFile(source, 'w') as archive:
                archive.writestr('Stronghold-Protocol/package.json', json.dumps({'version': '0.4.0'}))
                archive.writestr('Stronghold-Protocol/data/assets.json', json.dumps(assets))
                archive.writestr('Stronghold-Protocol/public/assets/audio/voice/cn/a.mp3', b'cn')
                archive.writestr('Stronghold-Protocol/public/assets/audio/voice/jp/a.mp3', b'jp')
                archive.writestr('Stronghold-Protocol/public/assets/audio/voice/en/a.mp3', b'en')
                archive.writestr('Stronghold-Protocol/public/assets/ui/icon.png', image.getvalue())
            parts, tag = publisher.build_parts(source, root / 'work')
            self.assertEqual(tag, 'assets-v0.4.0')
            manifest = publisher.prepare(parts, tag)
            self.assertEqual([item['name'] for item in manifest['metadata']], ['assets.json'])
            self.assertIn(f"?sha256={manifest['parts'][0]['sha256']}", manifest['parts'][0]['url'])
            self.assertIn(f"?sha256={manifest['metadata'][0]['sha256']}", manifest['metadata'][0]['url'])
            trimmed = json.loads((parts / 'assets.json').read_text(encoding='utf-8'))
            self.assertNotIn('voiceEn', trimmed['audio'])
            with zipfile.ZipFile(parts / 'assets-001.zip') as archive:
                self.assertIn('public/assets/audio/voice/cn/a.mp3', archive.namelist())
                self.assertIn('public/assets/audio/voice/jp/a.mp3', archive.namelist())
                self.assertNotIn('public/assets/audio/voice/en/a.mp3', archive.namelist())

    def test_reads_token_only_from_environment(self):
        with patch.dict('os.environ', {'GITEE_TOKEN': '  env-token-1  '}, clear=True):
            self.assertEqual(publisher.read_token(), 'env-token-1')
        with patch.dict('os.environ', {'GITEE_ACCESS_TOKEN': 'env-token-2'}, clear=True):
            self.assertEqual(publisher.read_token(), 'env-token-2')
        with patch.dict('os.environ', {}, clear=True):
            with self.assertRaisesRegex(ValueError, 'Gitee token not found in environment'):
                publisher.read_token()
        self.assertFalse(hasattr(publisher, 'BAKABOX_RELEASE'))

    def test_builds_full_offline_zip(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / 'source.zip'
            image = io.BytesIO()
            Image.new('RGBA', (20, 20), (1, 2, 3, 255)).save(image, format='PNG')
            assets = {'version': 1, 'hash': 'old', 'generator': 'test', 'stats': {}, 'audio': {
                'voice': {'a': '/assets/audio/voice/cn/a.mp3'},
            }, 'ui': {'icon': '/assets/ui/icon.png'}}
            with zipfile.ZipFile(source, 'w') as archive:
                archive.writestr('Stronghold-Protocol/package.json', json.dumps({'version': '0.4.0'}))
                archive.writestr('Stronghold-Protocol/data/assets.json', json.dumps(assets))
                archive.writestr('Stronghold-Protocol/public/assets/audio/voice/cn/a.mp3', b'cn')
                archive.writestr('Stronghold-Protocol/public/assets/ui/icon.png', image.getvalue())
            work = root / 'work'
            publisher.build_parts(source, work, full_zip=True)
            offline_zip = work / 'Stronghold-Protocol-v0.4.0-offline-assets.zip'
            self.assertTrue(offline_zip.is_file())
            with zipfile.ZipFile(offline_zip) as archive:
                self.assertIn('public/assets/ui/icon.png', archive.namelist())
                self.assertIn('data/assets.json', archive.namelist())

    def test_deletes_old_asset_releases_before_create_and_uploads_manifest_last(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            write_fixture_parts(
                directory,
                files={'001': b'part-1', '002': b'part-2'},
                version='0.4.1',
                metadata={'assets.json': b'{"ok":true}'},
            )
            manifest = publisher.prepare(directory, 'assets-v0.4.1')
            session = FakeGiteeSession(releases=[
                {'id': 10, 'tag_name': 'assets-v0.3.9', 'attachments': {'old.zip': b'old'}},
                {'id': 11, 'tag_name': 'v0.4.1', 'attachments': {'app.zip': b'keep'}},
                {'id': 12, 'tag_name': 'assets-v0.4.0', 'attachments': {'old2.zip': b'old2'}},
                {'id': 13, 'tag_name': 'release-notes', 'attachments': {}},
            ], per_page=2)

            rel_id = publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=session)
            self.assertEqual(session.deleted_tags, ['assets-v0.3.9', 'assets-v0.4.0'])
            # Non-asset releases preserved
            remaining_tags = {r['tag_name'] for r in session.releases}
            self.assertEqual(remaining_tags, {'v0.4.1', 'release-notes', 'assets-v0.4.1'})
            # Deletion strictly before CREATE and UPLOAD; manifest.json strictly last
            kinds = [c[0] for c in session.calls]
            last_delete = max(i for i, k in enumerate(kinds) if k == 'DELETE')
            first_create = min(i for i, k in enumerate(kinds) if k == 'CREATE')
            first_upload = min(i for i, k in enumerate(kinds) if k == 'UPLOAD')
            self.assertLess(last_delete, first_create)
            self.assertLess(first_create, first_upload)
            self.assertEqual(session.uploaded_order, ['assets-001.zip', 'assets-002.zip', 'assets.json', 'manifest.json'])
            target = next(r for r in session.releases if r['id'] == rel_id)
            self.assertIn('manifest.json', target['attachments'])

    def test_same_tag_changed_content_replaces_without_existing_differs_error(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            write_fixture_parts(directory, files={'001': b'new-content'}, version='0.4.1')
            manifest = publisher.prepare(directory, 'assets-v0.4.1')
            session = FakeGiteeSession(releases=[
                {'id': 20, 'tag_name': 'assets-v0.4.0', 'attachments': {}},
                {'id': 21, 'tag_name': 'assets-v0.4.1', 'attachments': {
                    'assets-001.zip': b'old-content',
                    'manifest.json': b'{"old":1}',
                }},
            ])

            new_id = publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=session)
            self.assertNotEqual(new_id, 21)
            self.assertEqual(set(session.deleted_tags), {'assets-v0.4.0', 'assets-v0.4.1'})
            kinds = [c[0] for c in session.calls]
            self.assertLess(max(i for i, k in enumerate(kinds) if k == 'DELETE'), kinds.index('CREATE'))
            self.assertEqual(session.uploaded_order, ['assets-001.zip', 'manifest.json'])

    def test_identical_target_skips_upload_and_still_cleans_other_asset_releases(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            write_fixture_parts(directory, files={'001': b'asset part'}, version='0.4.1')
            manifest = publisher.prepare(directory, 'assets-v0.4.1')
            manifest_bytes = publisher.serialize_manifest(manifest)
            session = FakeGiteeSession(releases=[
                {'id': 30, 'tag_name': 'assets-v0.4.0', 'attachments': {}},
                {'id': 31, 'tag_name': 'assets-v0.4.1', 'attachments': {
                    'assets-001.zip': b'asset part',
                    'manifest.json': manifest_bytes,
                }},
                {'id': 32, 'tag_name': 'v0.4.1', 'attachments': {}},
            ])

            rel_id = publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=session)
            self.assertEqual(rel_id, 31)
            self.assertEqual(session.deleted_tags, ['assets-v0.4.0'])
            self.assertEqual(session.uploaded_order, [])
            self.assertFalse(any(c[0] == 'CREATE' for c in session.calls))
            self.assertEqual({r['tag_name'] for r in session.releases}, {'assets-v0.4.1', 'v0.4.1'})

    def test_resumes_partial_target_and_replaces_unexpected_extra_files(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            write_fixture_parts(directory, files={'001': b'part1', '002': b'part2'}, version='0.4.1')
            manifest = publisher.prepare(directory, 'assets-v0.4.1')
            session = FakeGiteeSession(releases=[
                {'id': 40, 'tag_name': 'assets-v0.3.8', 'attachments': {}},
                {'id': 41, 'tag_name': 'assets-v0.4.1', 'attachments': {'assets-001.zip': b'part1'}},
            ])

            rel_id = publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=session)
            self.assertEqual(rel_id, 41)
            self.assertEqual(session.deleted_tags, ['assets-v0.3.8'])
            self.assertFalse(any(c[0] == 'CREATE' for c in session.calls))
            self.assertEqual(session.uploaded_order, ['assets-002.zip', 'manifest.json'])

            # Unexpected leftover file in target -> replace whole target
            session2 = FakeGiteeSession(releases=[
                {'id': 42, 'tag_name': 'assets-v0.4.1', 'attachments': {
                    'assets-001.zip': b'part1',
                    'stale.zip': b'extra',
                }},
            ])
            rel_id2 = publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=session2)
            self.assertNotEqual(rel_id2, 42)
            self.assertEqual(session2.deleted_tags, ['assets-v0.4.1'])
            self.assertEqual(session2.uploaded_order, ['assets-001.zip', 'assets-002.zip', 'manifest.json'])

    def test_multi_page_collection_before_delete_and_aborts_on_list_or_delete_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            write_fixture_parts(directory, files={'001': b'part1'}, version='0.4.1')
            manifest = publisher.prepare(directory, 'assets-v0.4.1')

            # Multi-page collection: 5 releases across 3 pages (per_page=2)
            releases = [
                {'id': 1, 'tag_name': 'assets-v0.1.0', 'attachments': {}},
                {'id': 2, 'tag_name': 'v0.1.0', 'attachments': {}},
                {'id': 3, 'tag_name': 'assets-v0.2.0', 'attachments': {}},
                {'id': 4, 'tag_name': 'assets-v0.3.0', 'attachments': {}},
                {'id': 5, 'tag_name': 'assets-latest', 'attachments': {}},
            ]
            session = FakeGiteeSession(releases=releases, per_page=2)
            publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=session, per_page=2)
            # All GET /releases pages happened before any DELETE
            first_delete = next(i for i, c in enumerate(session.calls) if c[0] == 'DELETE')
            release_gets = [i for i, c in enumerate(session.calls) if c[0] == 'GET' and c[1].endswith('/releases')]
            self.assertGreaterEqual(len(release_gets), 3)
            self.assertTrue(all(i < first_delete for i in release_gets))
            self.assertEqual(session.deleted_tags, ['assets-v0.1.0', 'assets-v0.2.0', 'assets-v0.3.0'])
            self.assertIn('v0.1.0', {r['tag_name'] for r in session.releases})
            self.assertIn('assets-latest', {r['tag_name'] for r in session.releases})

            # List failure aborts immediately without delete or upload
            failing_list = FakeGiteeSession(releases=releases, fail_list=True)
            with self.assertRaises(RuntimeError):
                publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=failing_list)
            self.assertEqual(failing_list.deleted_tags, [])
            self.assertEqual(failing_list.uploaded_order, [])
            self.assertFalse(any(c[0] == 'CREATE' for c in failing_list.calls))

            # Delete failure aborts immediately without create or upload
            failing_del = FakeGiteeSession(releases=[
                {'id': 1, 'tag_name': 'assets-v0.1.0', 'attachments': {}},
                {'id': 2, 'tag_name': 'assets-v0.2.0', 'attachments': {}},
            ], fail_delete_tags={'assets-v0.1.0'})
            with self.assertRaises(RuntimeError):
                publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=failing_del)
            self.assertEqual(failing_del.uploaded_order, [])
            self.assertFalse(any(c[0] == 'CREATE' for c in failing_del.calls))

    def test_rejects_invalid_tag_changed_local_file_and_oversize_with_zero_remote_calls(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            write_fixture_parts(directory, files={'001': b'data'}, version='0.4.1')
            for bad_tag in ('v0.4.1', 'assets-latest', 'assets-v..', '0.4.1'):
                with self.assertRaisesRegex(ValueError, 'invalid release tag'):
                    publisher.prepare(directory, bad_tag)
            with self.assertRaisesRegex(ValueError, 'match manifest version'):
                publisher.prepare(directory, 'assets-v0.4.2')

            manifest = publisher.prepare(directory, 'assets-v0.4.1')
            # Exceeding max_total_bytes (including manifest) or invalid tag/version must fail with zero remote calls
            session = FakeGiteeSession(releases=[{'id': 9, 'tag_name': 'assets-v0.4.0', 'attachments': {}}])
            for bad_tag in ('v0.4.1', 'assets-latest'):
                with self.assertRaisesRegex(ValueError, 'invalid release tag'):
                    publisher.publish(directory, bad_tag, manifest, 'test-token', session=session)
            with self.assertRaisesRegex(ValueError, 'match manifest version'):
                publisher.publish(directory, 'assets-v0.4.2', manifest, 'test-token', session=session)
            missing_version = dict(manifest)
            missing_version.pop('version')
            with self.assertRaisesRegex(ValueError, 'match manifest version'):
                publisher.publish(directory, 'assets-v0.4.1', missing_version, 'test-token', session=session)
            non_str_version = dict(manifest, version=41)
            with self.assertRaisesRegex(ValueError, 'match manifest version'):
                publisher.publish(directory, 'assets-v0.4.1', non_str_version, 'test-token', session=session)
            self.assertEqual(session.calls, [])
            with self.assertRaisesRegex(ValueError, 'exceeds limit'):
                publisher.prepare(directory, 'assets-v0.4.1', max_total_bytes=10)
            with self.assertRaisesRegex(ValueError, 'exceeds limit'):
                publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=session, max_total_bytes=10)
            self.assertEqual(session.calls, [])

            # Corrupted local file must fail before remote calls
            (directory / 'assets-001.zip').write_bytes(b'corrupted')
            with self.assertRaisesRegex(ValueError, 'SHA-256 mismatch'):
                publisher.prepare(directory, 'assets-v0.4.1')
            with self.assertRaisesRegex(ValueError, 'SHA-256 mismatch'):
                publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=session)
            self.assertEqual(session.calls, [])

    def test_repeated_or_truncated_pagination_aborts_without_remote_mutation(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            write_fixture_parts(directory, version='0.4.1')
            manifest = publisher.prepare(directory, 'assets-v0.4.1')
            for headers, entries in (({}, [{'id': 9, 'tag_name': 'assets-v0.4.0'}]),
                                     ({'total_page': '2'}, [{'id': 9, 'tag_name': 'assets-v0.4.0'}]),
                                     ({'total_page': '2'}, [])):
                with self.subTest(headers=headers):
                    session = FakeGiteeSession()
                    with patch.object(session, 'get', return_value=Response(200, entries, headers=headers)):
                        with self.assertRaisesRegex(RuntimeError, 'incomplete Gitee releases pagination'):
                            publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=session)
                    self.assertEqual(session.deleted_tags, [])
                    self.assertEqual(session.uploaded_order, [])
                    self.assertFalse(any(c[0] in ('DELETE', 'CREATE', 'UPLOAD') for c in session.calls))

            # Releases pagination limit (>1000 pages) must abort with zero remote mutation
            rel_limit_session = FakeGiteeSession()
            def endless_releases(url, params=None, **kwargs):
                page = int((params or {}).get('page', 1))
                rel_limit_session.calls.append(('GET', url, dict(params or {})))
                return Response(200, [{'id': page, 'tag_name': 'v0.0.1'}])
            with patch.object(rel_limit_session, 'get', side_effect=endless_releases):
                with self.assertRaisesRegex(RuntimeError, 'Gitee releases pagination limit exceeded'):
                    publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=rel_limit_session)
            self.assertEqual(rel_limit_session.deleted_tags, [])
            self.assertEqual(rel_limit_session.uploaded_order, [])
            self.assertFalse(any(c[0] in ('DELETE', 'CREATE', 'UPLOAD') for c in rel_limit_session.calls))

    def test_attachment_pagination_failures_abort_with_zero_remote_mutation(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            write_fixture_parts(directory, version='0.4.1')
            manifest = publisher.prepare(directory, 'assets-v0.4.1')

            base_releases = [
                {'id': 10, 'tag_name': 'assets-v0.4.0', 'attachments': {'old.zip': b'old'}},
                {'id': 11, 'tag_name': 'assets-v0.4.1', 'attachments': {'assets-001.zip': b'asset part'}},
            ]

            # 1. Repeated / truncated attachment pagination
            for headers, entries in (({}, [{'name': 'assets-001.zip'}]),
                                     ({'total_page': '2'}, [{'name': 'assets-001.zip'}]),
                                     ({'total_page': '2'}, [])):
                with self.subTest(headers=headers):
                    session = FakeGiteeSession(releases=base_releases)
                    orig_get = session.get
                    def attach_broken(url, params=None, **kwargs):
                        if urlparse(url).path.endswith('/attach_files'):
                            session.calls.append(('GET', url, dict(params or {})))
                            return Response(200, entries, headers=headers)
                        return orig_get(url, params=params, **kwargs)
                    with patch.object(session, 'get', side_effect=attach_broken):
                        with self.assertRaisesRegex(RuntimeError, 'incomplete Gitee attachments pagination'):
                            publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=session)
                    self.assertEqual(session.deleted_tags, [])
                    self.assertEqual(session.uploaded_order, [])
                    self.assertFalse(any(c[0] in ('DELETE', 'CREATE', 'UPLOAD') for c in session.calls))

            # 2. Attachment pagination limit (>1000 pages)
            limit_session = FakeGiteeSession(releases=base_releases)
            orig_limit_get = limit_session.get
            def endless_attachments(url, params=None, **kwargs):
                if urlparse(url).path.endswith('/attach_files'):
                    page = int((params or {}).get('page', 1))
                    limit_session.calls.append(('GET', url, dict(params or {})))
                    return Response(200, [{'name': f'extra-{page}.zip'}])
                return orig_limit_get(url, params=params, **kwargs)
            with patch.object(limit_session, 'get', side_effect=endless_attachments):
                with self.assertRaisesRegex(RuntimeError, 'Gitee attachments pagination limit exceeded'):
                    publisher.publish(directory, 'assets-v0.4.1', manifest, 'test-token', session=limit_session)
            self.assertEqual(limit_session.deleted_tags, [])
            self.assertEqual(limit_session.uploaded_order, [])
            self.assertFalse(any(c[0] in ('DELETE', 'CREATE', 'UPLOAD') for c in limit_session.calls))

    def test_cli_default_and_dry_run_do_not_require_token_and_output_utf8(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / 'prepared parts'
            directory.mkdir()
            write_fixture_parts(directory, files={'001': b'part-data'}, version='0.4.1')
            script = str(Path(__file__).parents[1] / 'tools/publish-assets.py')
            clean_env = {k: v for k, v in os.environ.items() if k not in ('GITEE_TOKEN', 'GITEE_ACCESS_TOKEN')}

            for extra_args in ([], ['--dry-run'], ['--publish', '--dry-run']):
                proc = subprocess.run(
                    [sys.executable, script, str(directory), '--tag', 'assets-v0.4.1',
                     '--target', 'release/v0.4.1', '--max-total-bytes', '1000000', *extra_args],
                    env=clean_env,
                    capture_output=True,
                    text=True,
                    encoding='utf-8',
                    timeout=30,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
                self.assertIn('assets-v0.4.1', proc.stdout)
                self.assertIn('总上传大小', proc.stdout)
                self.assertIn('未读取 token', proc.stdout)
                self.assertIn('无需重新打包', proc.stdout)
                command = proc.stdout.splitlines()[-1]
                self.assertIn(str(directory.resolve()), command)
                self.assertIn(str(Path(script).resolve()), command)
                self.assertIn('--tag', command)
                self.assertIn('assets-v0.4.1', command)
                self.assertIn('--publish', command)
                self.assertIn('--target', command)
                self.assertIn('release/v0.4.1', command)
                self.assertIn('--max-total-bytes', command)
                self.assertIn('1000000', command)
                self.assertNotIn('--source', command)
                self.assertNotIn('--dry-run', command)


if __name__ == '__main__':
    unittest.main()
