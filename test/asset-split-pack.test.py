import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
import zipfile


spec = importlib.util.spec_from_file_location('asset_split_pack', Path(__file__).parents[1] / 'tools/asset-split-pack.py')
splitter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(splitter)


class AssetSplitPackTest(unittest.TestCase):
    def test_parts_are_importable_and_match_their_digests(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'prepared'
            model = root / 'public/assets/spine/op/example/front'
            model.mkdir(parents=True)
            for name in ('example.skel', 'example.atlas', 'example.webp'):
                (model / name).write_bytes(name.encode())
            output = Path(temp) / 'parts'
            manifest = splitter.build(root, output, 'https://example.org/release', '1')
            self.assertEqual(len(manifest['parts']), 1)
            part = manifest['parts'][0]
            data = (output / 'assets-001.zip').read_bytes()
            self.assertEqual(part['bytes'], len(data))
            self.assertEqual(part['sha256'], hashlib.sha256(data).hexdigest())
            self.assertEqual(part['url'], f"https://example.org/release/assets-001.zip?sha256={part['sha256']}")
            with zipfile.ZipFile(output / 'assets-001.zip') as archive:
                self.assertEqual(len(archive.namelist()), 3)
                self.assertTrue(all(name.startswith('public/assets/') for name in archive.namelist()))
            second = Path(temp) / 'parts-again'
            repeated = splitter.build(root, second, 'https://example.org/release', '1')
            self.assertEqual(repeated['parts'][0]['sha256'], part['sha256'])

    def test_model_members_stay_together_across_parts(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'prepared'
            model = root / 'public/assets/spine/op/example/front'
            model.mkdir(parents=True)
            for name in ('example.skel', 'example.atlas', 'example.webp'):
                (model / name).write_bytes(b'x' * 40)
            icon = root / 'public/assets/ui/icon.png'
            icon.parent.mkdir(parents=True)
            icon.write_bytes(b'y' * 40)
            previous_limit = splitter.PART_LIMIT
            splitter.PART_LIMIT = 3900
            try:
                manifest = splitter.build(root, Path(temp) / 'parts', 'https://example.org/release', '1')
            finally:
                splitter.PART_LIMIT = previous_limit
            self.assertEqual(len(manifest['parts']), 2)
            with zipfile.ZipFile(Path(temp) / 'parts/assets-001.zip') as archive:
                self.assertEqual(len(archive.namelist()), 3)


if __name__ == '__main__':
    unittest.main()
