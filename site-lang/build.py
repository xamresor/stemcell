#!/usr/bin/env python3
"""site/index.html (English) + site-lang/strings.txt -> site/{lv,ru,de}/index.html.
Run after every change of the English page. It names each visible text without a translation and each translation without a text, and then ends with an error.
`@text` is replaced where it stands alone between tags, quotes or line ends; `=code` is replaced as it is."""
import os, re, sys
os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
KEEP = {'Node', 'Blood', 'EN', 'LV', 'RU', 'DE', 'Stem Cell', 'AGPL-3.0', 'knowledge-index.sereda.lv', '/llms.txt', 'npm run try', '&nbsp;&nbsp;&nbsp;', 'genome/lead-triage', '$ stem-cell on contact-intake', 'English', 'Latviešu', 'Русский', 'Deutsch'}
T, key = {}, None
def quoted(m, k, v):
    """The translation made safe for the place it goes to: a script string or an attribute."""
    s, q = m.string, m.string[m.start() - 1]
    if k[0] == '=' or q not in '"\'`': return v
    if s.rfind('<script', 0, m.start()) > s.rfind('</script>', 0, m.start()): return v.replace('\\', '\\\\').replace(q, '\\' + q)
    return v.replace('"', '&quot;') if q == '"' else v
for line in open('site-lang/strings.txt', encoding='utf-8'):
    line = line.rstrip('\n')
    if line[:1] in '@=' and line: key = line; T[key] = {}
    elif line: T[key][line[:2]] = line[3:]
note = [f'incomplete: {k}' for k, v in T.items() if set(v) != {'lv', 'ru', 'de'}]
src, used = open('site/index.html', encoding='utf-8').read(), set()
for code in ('lv', 'ru', 'de'):
    h, back = src, []
    for k in sorted(T, key=len, reverse=True):
        v = T[k].get(code)
        if v is None: continue
        def put(m, k=k, v=v): used.add(k); back.append(quoted(m, k, v)); return f'\0{len(back) - 1}\1'
        h = re.sub(re.escape(k[1:]) if k[0] == '=' else r'(?<=[>\n"\'`])' + re.escape(k[1:]) + r'(?=[<\n"\'`])', put, h)
    body = re.sub(r'(?s)<script.*?</script>|<pre>.*?</pre>|<div class="src">.*?</div>|<div class="tree">.*?</div>|<div class="cmd" id="cmds">.*?</div>', '', h[h.index('<body'):])
    left = [x.strip() for x in re.findall(r'>([^<>\0]+)<', body)] + re.findall(r'(?:alt|aria-label)="([^"\0]+)"', body)
    note += [f'{code}: not translated: {x[:90]}' for x in left if re.search('[A-Za-z]{2}', x) and x not in KEEP]
    h = re.sub('\0(\\d+)\1', lambda m: back[int(m[1])], h)
    h = h.replace('<html lang="en">', f'<html lang="{code}">').replace('url(fonts/', 'url(../fonts/').replace('href="favicon.svg"', 'href="../favicon.svg"')
    h = h.replace('<link rel="canonical" href="https://stemcell.sereda.lv/">', f'<link rel="canonical" href="https://stemcell.sereda.lv/{code}/">').replace('og:url" content="https://stemcell.sereda.lv/"', f'og:url" content="https://stemcell.sereda.lv/{code}/"')
    h = h.replace('<a aria-current="true" href="/"', f'<a aria-current="true" href="/{code}/"').replace('<a href="/blood/"', f'<a href="/{code}/blood/"')   # the switch
    h = h.replace('<a href="/" aria-current="page"', '<a href="/"').replace(f'<a href="/{code}/"', f'<a href="/{code}/" aria-current="page"')
    note += [f'{code}: the link #{x} leads nowhere' for x in sorted(set(re.findall(r'href="#([^"]+)"', h))) if f'id="{x}"' not in h]
    os.makedirs(f'site/{code}', exist_ok=True); open(f'site/{code}/index.html', 'w', encoding='utf-8').write(h)
note += [f'unused: {k[:90]}' for k in T if k not in used]
print('\n'.join(note) or 'ok'); sys.exit(bool(note))
