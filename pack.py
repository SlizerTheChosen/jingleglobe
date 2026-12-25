"""Packs docs/ into one HTML file that opens with a double-click: python3 pack.py "Jingle Globe.html" """
import base64, glob, json, os, re, sys
D = 'docs/'; M = {'glb': 'model/gltf-binary', 'webp': 'image/webp', 'mp3': 'audio/mpeg', 'woff2': 'font/woff2'}
P = sys.argv[2] if len(sys.argv) > 2 else None  # optional folder of models saved without Meshopt compression
src = lambda f: os.path.join(P, os.path.basename(f)) if P and f.endswith('.glb') else D + f
u = lambda f: f"data:{M[f.rsplit('.', 1)[1]]};base64," + base64.b64encode(open(src(f), 'rb').read()).decode()
A = {f[len(D):]: u(f[len(D):]) for k in ('models', 'places', 'thumbs', 'audio') for f in sorted(glob.glob(D + k + '/*'))}
css = re.sub(r'url\((fonts/[^)]+)\)', lambda m: f'url({u(m[1])})', open(D + 'style.css').read()); js = open(D + 'app.js').read().replace('</script', '<\\/script')
h = open(D + 'index.html').read().replace('<link rel="stylesheet" href="style.css">', '<style>' + css + '</style>').replace('<meta property="og:image" content="share.jpg">', '')
h = h.replace('<script type="module" src="app.js"></script>', '<script>window.__A=' + json.dumps(A) + '</script><script type="module">' + js + '</script>')
open(sys.argv[1], 'w').write(h); print(round(os.path.getsize(sys.argv[1]) / 1e6, 1), 'MB')
