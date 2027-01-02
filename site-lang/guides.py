#!/usr/bin/env python3
"""site-lang/guides/<name>.html (title, description, text) -> site/guides/<name>/index.html, and the addresses in site/sitemap.xml.
The first two lines of a guide are `title: ...` and `description: ...`. English only."""
import glob, html, json, os, re
os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
BASE, DATE = 'https://stemcell.sereda.lv', '2027-01-02'
PAGE = '''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title}</title>
<meta name="description" content="{desc}">
<link rel="canonical" href="{url}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<meta property="og:type" content="article">
<meta property="og:site_name" content="Stem Cell">
<meta property="og:url" content="{url}">
<meta property="og:title" content="{title}">
<meta property="og:description" content="{desc}">
<meta property="og:image" content="https://stemcell.sereda.lv/og.png">
<meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">{ld}</script>
<script defer src="https://stats.sereda.lv/script.js" data-website-id="d5c5ba4d-6ff3-4c02-92eb-a69d2c0f7622"></script>
<link rel="stylesheet" href="/guides/guide.css">
</head>
<body>
<header><div class="wrap"><a class="brand" href="/"><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="7.5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="6.5" cy="7.5" r="1.6" fill="#D98A1E"/><circle cx="11.5" cy="10.5" r="1.6" fill="#23917F"/></svg>Stem Cell</a><a href="/#install" data-umami-event="guide-install">Install</a><a href="https://github.com/xamresor/stemcell" data-umami-event="source" data-umami-event-from="guide">Source</a></div></header>
<main><article class="wrap">
{body}
</article></main>
<footer><div class="wrap"><span>Romans Sereda, Riga. <time datetime="{date}">2 January 2027</time></span>{links}<a href="https://knowledge-index.sereda.lv/?ref=stemcell" data-umami-event="ki" data-umami-event-from="guide">Knowledge Index: code search for agents</a></div></footer>
</body>
</html>
'''
found = []
for f in sorted(glob.glob('site-lang/guides/*.html')):
    t, d, body = open(f, encoding='utf-8').read().split('\n', 2)
    found.append((os.path.basename(f)[:-5], t.removeprefix('title: '), d.removeprefix('description: '), body.strip()))
for name, title, desc, body in found:
    url = f'{BASE}/guides/{name}/'
    ld = {'@context': 'https://schema.org', '@type': 'TechArticle', 'headline': title, 'description': desc, 'url': url, 'image': f'{BASE}/og.png', 'inLanguage': 'en',
          'datePublished': DATE, 'dateModified': DATE, 'author': {'@type': 'Person', 'name': 'Romans Sereda', 'url': 'https://romans.sereda.lv/'}}
    links = ''.join(f'<a href="/guides/{n}/">{html.escape(t)}</a>' for n, t, _, _ in found if n != name)
    os.makedirs(f'site/guides/{name}', exist_ok=True)
    open(f'site/guides/{name}/index.html', 'w', encoding='utf-8').write(PAGE.format(title=html.escape(title), desc=html.escape(desc), url=url, ld=json.dumps(ld, ensure_ascii=False), body=body, links=links, date=DATE))
s = open('site/sitemap.xml', encoding='utf-8').read()
s = re.sub(r'<url><loc>[^<]*/guides/.*?</url>\n', '', s)
s = s.replace('</urlset>', ''.join(f'<url><loc>{BASE}/guides/{n}/</loc><lastmod>{DATE}</lastmod></url>\n' for n, *_ in found) + '</urlset>')
open('site/sitemap.xml', 'w', encoding='utf-8').write(s); print('ok', len(found))
