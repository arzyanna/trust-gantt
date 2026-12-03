"""Give every JS and CSS file a version stamp in index.html.

GitHub Pages lets browsers keep files for 10 minutes. Without stamps, a
browser can combine a new app.js with an old cached model.js right after an
update, which can break the page. This script points index.html at
"file.js?v=<hash of its contents>" for every file (through an import map for
the JavaScript modules), so a browser always loads one consistent set.

Run it before committing (the git pre-commit hook does this for you):

    python tools/stamp.py
"""

import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INDEX = ROOT / 'index.html'


def short_hash(path: Path) -> str:
    return hashlib.sha1(path.read_bytes()).hexdigest()[:10]


def main() -> bool:
    html = INDEX.read_text(encoding='utf-8')
    original = html

    modules = sorted((ROOT / 'js').glob('*.js'))
    imports = {f'./js/{p.name}': f'./js/{p.name}?v={short_hash(p)}' for p in modules}
    importmap = json.dumps({'imports': imports}, indent=2).replace('\n', '\n  ')
    block = f'<!-- importmap:start -->\n  <script type="importmap">\n  {importmap}\n  </script>\n  <!-- importmap:end -->'

    html, n = re.subn(r'<!-- importmap:start -->.*?<!-- importmap:end -->', lambda _: block, html, flags=re.S)
    if n == 0:
        # First run: put the import map just before the app's module script.
        html, n = re.subn(r'(\s*)(<script type="module" src="js/app\.js[^"]*"></script>)',
                          lambda m: f'{m.group(1)}{block}{m.group(1)}{m.group(2)}', html)
        if n == 0:
            raise SystemExit('Could not find the app.js script tag in index.html')

    html = re.sub(r'src="js/app\.js[^"]*"', f'src="js/app.js?v={short_hash(ROOT / "js/app.js")}"', html)
    html = re.sub(r'href="css/app\.css[^"]*"', f'href="css/app.css?v={short_hash(ROOT / "css/app.css")}"', html)

    if html != original:
        INDEX.write_text(html, encoding='utf-8', newline='\n')
        print('index.html: version stamps updated')
        return True
    print('index.html: version stamps already up to date')
    return False


if __name__ == '__main__':
    main()
