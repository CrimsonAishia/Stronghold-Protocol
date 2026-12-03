import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

from PIL import Image


spec = importlib.util.spec_from_file_location('prepare_release_assets', Path(__file__).parents[1] / 'tools/prepare-release-assets.py')
preparer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preparer)


class PrepareReleaseAssetsTest(unittest.TestCase):
    def test_optimise_png_preserves_rgba_pixels(self):
        image = io.BytesIO()
        img = Image.new('RGBA', (40, 40), (12, 34, 56, 128))
        img.save(image, format='PNG')
        original_data = image.getvalue()
        optimised = preparer.optimise_png(original_data)
        self.assertIsInstance(optimised, bytes)
        with Image.open(io.BytesIO(optimised)) as decoded:
            self.assertEqual(decoded.size, (40, 40))
            self.assertEqual(decoded.convert('RGBA').tobytes(), img.tobytes())

    def test_build_prunes_voices_and_updates_manifest(self):
        with tempfile.TemporaryDirectory() as temp:
            temp_path = Path(temp)
            source_zip = temp_path / 'source.zip'
            output_dir = temp_path / 'prepared'

            img_bytes = io.BytesIO()
            Image.new('RGBA', (10, 10), (255, 0, 0, 255)).save(img_bytes, format='PNG')

            assets_data = {
                'version': 1,
                'hash': 'oldhash',
                'generator': 'test',
                'stats': {'files': 5, 'bytes': 1000, 'voiceEnChars': 10},
                'audio': {
                    'voice': {'char1': '/assets/audio/voice/cn/char1.mp3'},
                    'voiceJp': {'char1': '/assets/audio/voice/jp/char1.mp3'},
                    'voiceEn': {'char1': '/assets/audio/voice/en/char1.mp3'},
                    'voiceKr': {'char1': '/assets/audio/voice/kr/char1.mp3'},
                    'voiceNative': {'char1': '/assets/audio/voice/native/char1.mp3'},
                },
                'ui': {'btn': '/assets/ui/btn.png'},
            }

            with zipfile.ZipFile(source_zip, 'w') as archive:
                archive.writestr('Stronghold-Protocol/data/assets.json', json.dumps(assets_data))
                archive.writestr('Stronghold-Protocol/data/local-assets.json', json.dumps({}))
                archive.writestr('Stronghold-Protocol/data/local-fx.json', json.dumps({}))
                archive.writestr('Stronghold-Protocol/public/assets/audio/voice/cn/char1.mp3', b'cn-audio')
                archive.writestr('Stronghold-Protocol/public/assets/audio/voice/jp/char1.mp3', b'jp-audio')
                archive.writestr('Stronghold-Protocol/public/assets/audio/voice/en/char1.mp3', b'en-audio')
                archive.writestr('Stronghold-Protocol/public/assets/audio/voice/kr/char1.mp3', b'kr-audio')
                archive.writestr('Stronghold-Protocol/public/assets/audio/voice/native/char1.mp3', b'native-audio')
                archive.writestr('Stronghold-Protocol/public/assets/ui/btn.png', img_bytes.getvalue())

            stats = preparer.build(source_zip, output_dir)
            self.assertEqual(stats['voice_files_omitted'], 3)
            self.assertTrue((output_dir / 'public/assets/audio/voice/cn/char1.mp3').is_file())
            self.assertTrue((output_dir / 'public/assets/audio/voice/jp/char1.mp3').is_file())
            self.assertFalse((output_dir / 'public/assets/audio/voice/en/char1.mp3').exists())

            trimmed_assets = json.loads((output_dir / 'data/assets.json').read_text(encoding='utf-8'))
            self.assertIn('voice', trimmed_assets['audio'])
            self.assertIn('voiceJp', trimmed_assets['audio'])
            self.assertNotIn('voiceEn', trimmed_assets['audio'])
            self.assertNotIn('voiceKr', trimmed_assets['audio'])
            self.assertNotIn('voiceNative', trimmed_assets['audio'])
            self.assertNotIn('voiceEnChars', trimmed_assets['stats'])
            self.assertNotEqual(trimmed_assets['hash'], 'oldhash')
            self.assertTrue((output_dir / 'build-report.json').is_file())

    def test_validate_manifests_raises_on_missing_art(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            manifests = {'assets.json': {'missing': '/assets/not_found.png'}}
            with self.assertRaisesRegex(ValueError, 'manifest files are missing'):
                preparer.validate_manifests(out, manifests)

    def test_validate_manifests_rejects_unsafe_paths(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            manifests = {'assets.json': {'bad': '/assets/../secret.txt'}}
            with self.assertRaisesRegex(ValueError, 'unsafe manifest path'):
                preparer.validate_manifests(out, manifests)


if __name__ == '__main__':
    unittest.main()
