"""Construit la base d'aliments de FitJo (lancé chaque mois par GitHub Actions).

- data/ciqual.json   : table Ciqual de l'ANSES (aliments bruts, valeurs officielles)
- data/produits.json : produits Open Food Facts vendus en France, avec en priorité
                       les marques Leclerc (Marque Repère, Eco+...) et les grandes marques courantes
- data/report.txt    : résumé de la dernière construction

En cas d'échec d'une source, l'ancien fichier est conservé.
"""
import csv, gzip, io, json, math, os, re, sys, time, unicodedata, urllib.request
from datetime import date

OUT = os.path.join(os.path.dirname(__file__), '..', 'data')
UA = {'User-Agent': 'FitJo/1.0 (appli perso de suivi nutrition; github.com/johan-954/FitJo)'}
report = [f'Construction du {date.today().isoformat()}']

OFF_CSV = os.environ.get('OFF_CSV', 'https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz')
CIQUAL_SRC = os.environ.get('CIQUAL_SRC', '')  # fichier local ou URL, pour les tests
MAX_LECLERC = 15000
MAX_AUTRES = 8000

# marques distributeur Leclerc (comparées au texte des marques, en minuscules et sans accents)
LECLERC_BRANDS = ['marque repere', 'eco+', 'eco +', 'leclerc', 'nos regions ont du talent', 'bio village',
                  'delisse', 'chabrior', 'paturages', 'notre jardin', 'jafaden', 'tables du monde',
                  'entracte', 'pom lisse', 'la bonne recette']


def log(*a):
    msg = ' '.join(str(x) for x in a)
    print(msg, flush=True)
    report.append(msg)


def plain(s):
    s = unicodedata.normalize('NFD', str(s or '').lower())
    return ''.join(c for c in s if unicodedata.category(c) != 'Mn')


def num(v):
    """'12,5' -> 12.5 ; '< 0,5' -> 0.25 ; 'traces' -> 0 ; '-' ou vide -> None"""
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return None if (isinstance(v, float) and math.isnan(v)) else float(v)
    s = str(v).strip().lower().replace(',', '.').replace('\xa0', '')
    if not s or s in ('-', 'nan', 'none'):
        return None
    if s.startswith('trace'):
        return 0.0
    half = s.startswith('<')
    m = re.search(r'\d+(\.\d+)?', s)
    if not m:
        return None
    x = float(m.group())
    return x / 2 if half else x


def plausible(k, p, g, l):
    if None in (k, p, g, l):
        return False
    if not (0 <= k <= 900 and 0 <= p <= 100 and 0 <= g <= 100 and 0 <= l <= 100):
        return False
    if p + g + l > 105:
        return False
    calc = 4 * p + 4 * g + 9 * l
    # tolérance large (fibres, alcool, polyols, arrondis des étiquettes)
    return abs(calc - k) <= max(40, 0.3 * k)


def get(url, timeout=120):
    req = urllib.request.Request(url, headers=UA)
    return urllib.request.urlopen(req, timeout=timeout)


def save(name, obj):
    path = os.path.join(OUT, name)
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False, separators=(',', ':'))
    os.replace(tmp, path)
    log(f'{name} : {os.path.getsize(path) // 1024} Ko')


# ---------------------------------------------------------------- Ciqual
def ciqual_candidates():
    if CIQUAL_SRC:
        return [CIQUAL_SRC]
    urls = []
    try:
        with get('https://www.data.gouv.fr/api/1/datasets/?q=ciqual&page_size=20', 60) as r:
            data = json.load(r)
        res = []
        for d in data.get('data', []):
            for x in d.get('resources', []):
                fmt = (x.get('format') or '').lower()
                t = plain((x.get('title') or '') + ' ' + (x.get('url') or ''))
                if fmt in ('xlsx', 'xls', 'csv') and 'ciqual' in t and not any(w in t for w in ('source', 'composant', 'const', ' en', '_en', 'english')):
                    res.append((x.get('last_modified') or x.get('created_at') or '', x['url']))
        res.sort(reverse=True)
        urls += [u for _, u in res]
        log('Ciqual : ressources trouvées sur data.gouv.fr :', len(res))
    except Exception as e:
        log('Ciqual : data.gouv.fr indisponible :', e)
    urls += ['https://ciqual.anses.fr/cms/sites/default/files/inline-files/Table%20Ciqual%202020_FR_2020%2007%2007.xls']
    return urls


def read_table(src):
    import pandas as pd
    if os.path.exists(src):
        raw = open(src, 'rb').read()
    else:
        with get(src, 180) as r:
            raw = r.read()
    low = src.lower()
    if low.endswith('.csv') or raw[:200].count(b';') > 3:
        for enc in ('utf-8', 'latin-1'):
            try:
                return pd.read_csv(io.BytesIO(raw), sep=None, engine='python', encoding=enc, dtype=str)
            except Exception:
                pass
    try:
        return pd.read_excel(io.BytesIO(raw), dtype=str)
    except Exception:
        return pd.read_excel(io.BytesIO(raw), dtype=str, engine='xlrd')


def pick_col(cols, must, prefer=()):
    c = [x for x in cols if all(m in plain(x) for m in must)]
    for p in prefer:
        best = [x for x in c if p in plain(x)]
        if best:
            return best[0]
    return c[0] if c else None


def build_ciqual():
    for src in ciqual_candidates():
        try:
            df = read_table(src)
            cols = list(df.columns)
            cn = pick_col(cols, ['alim_nom_fr']) or pick_col(cols, ['nom', 'fr'])
            ck = pick_col(cols, ['kcal/100'], ['1169'])
            cp = pick_col(cols, ['proteines'], ['jones', '6.25', '6,25'])
            cg = pick_col(cols, ['glucides'])
            cl = pick_col(cols, ['lipides'])
            if not all((cn, ck, cp, cg, cl)):
                log('Ciqual : colonnes introuvables dans', src, '->', cn, ck, cp, cg, cl)
                continue
            rows, seen = [], set()
            for _, r in df.iterrows():
                n = str(r[cn] or '').strip()
                k, p, g, l = num(r[ck]), num(r[cp]), num(r[cg]), num(r[cl])
                if not n or n == 'nan' or k is None:
                    continue
                p, g, l = p or 0.0, g or 0.0, l or 0.0
                if not (0 <= k <= 900) or plain(n) in seen:
                    continue
                seen.add(plain(n))
                rows.append([n, round(k), round(p, 1), round(g, 1), round(l, 1)])
            if len(rows) < 500:
                log('Ciqual : trop peu de lignes dans', src, len(rows))
                continue
            rows.sort(key=lambda x: plain(x[0]))
            save('ciqual.json', {'v': date.today().isoformat(), 'src': src, 'f': rows})
            log('Ciqual :', len(rows), 'aliments depuis', src)
            return True
        except Exception as e:
            log('Ciqual : échec avec', src, ':', repr(e)[:200])
    log('Ciqual : aucune source utilisable, ancien fichier conservé')
    return False


# ---------------------------------------------------------------- Open Food Facts
def is_leclerc(brands, stores):
    b, s = plain(brands), plain(stores)
    if 'leclerc' in s:
        return True
    parts = [x.strip() for x in b.split(',')]
    return any(any(x == t or x.startswith(t + ' ') for t in LECLERC_BRANDS) for x in parts)


def build_off():
    csv.field_size_limit(sys.maxsize)
    t0 = time.time()
    try:
        src = OFF_CSV
        stream = open(src, 'rb') if os.path.exists(src) else get(src, 600)
        text = io.TextIOWrapper(gzip.GzipFile(fileobj=stream) if src.endswith('.gz') else stream, encoding='utf-8', errors='replace', newline='')
        rd = csv.reader(text, delimiter='\t', quoting=csv.QUOTE_NONE)
        head = next(rd)
        ix = {h: i for i, h in enumerate(head)}
        need = ['code', 'product_name', 'brands', 'countries_tags', 'energy-kcal_100g', 'proteins_100g', 'carbohydrates_100g', 'fat_100g']
        miss = [n for n in need if n not in ix]
        if miss:
            log('OFF : colonnes manquantes', miss)
            return False
        g_ = lambda row, k: row[ix[k]] if k in ix and ix[k] < len(row) else ''
        lec, oth, total, fr = [], [], 0, 0
        for row in rd:
            total += 1
            if total % 500000 == 0:
                print(f'  {total} lignes lues, {len(lec)} Leclerc, {len(oth)} autres, {int(time.time() - t0)} s', flush=True)
            if 'en:france' not in g_(row, 'countries_tags'):
                continue
            fr += 1
            name = (g_(row, 'product_name_fr') or g_(row, 'product_name')).strip()
            if not name or len(name) > 90:
                continue
            k = num(g_(row, 'energy-kcal_100g'))
            if k is None:
                e = num(g_(row, 'energy_100g'))
                k = e / 4.184 if e is not None else None
            p, gl, l = num(g_(row, 'proteins_100g')), num(g_(row, 'carbohydrates_100g')), num(g_(row, 'fat_100g'))
            if not plausible(k, p, gl, l):
                continue
            brands = g_(row, 'brands')
            brand = brands.split(',')[0].strip()[:40]
            scans = num(g_(row, 'unique_scans_n')) or 0
            por = num(g_(row, 'serving_quantity'))
            por = round(por) if por and 5 <= por <= 1000 else 0
            item = [name, brand, round(k), round(p, 1), round(gl, 1), round(l, 1), por, g_(row, 'code')]
            if is_leclerc(brands, g_(row, 'stores')):
                lec.append((scans, item))
            elif scans >= 2:
                oth.append((scans, item))
        log(f'OFF : {total} produits lus, {fr} vendus en France, en {int(time.time() - t0)} s')
        lec.sort(key=lambda x: -x[0])
        oth.sort(key=lambda x: -x[0])
        out, seen = [], set()
        for flag, group, cap in ((1, lec, MAX_LECLERC), (0, oth, MAX_AUTRES)):
            n = 0
            for _, it in group:
                key = plain(it[0] + '|' + it[1])
                if key in seen:
                    continue
                seen.add(key)
                out.append(it + [flag])
                n += 1
                if n >= cap:
                    break
            log(f'OFF : {n} produits {"Leclerc" if flag else "autres marques"} retenus')
        if len(out) < 1000:
            log('OFF : trop peu de produits, ancien fichier conservé')
            return False
        save('produits.json', {'v': date.today().isoformat(), 'f': out})
        return True
    except Exception as e:
        log('OFF : échec :', repr(e)[:300])
        return False


if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    only = sys.argv[1:]
    if not only or 'ciqual' in only:
        build_ciqual()
    if not only or 'off' in only:
        build_off()
    with open(os.path.join(OUT, 'report.txt'), 'w', encoding='utf-8') as f:
        f.write('\n'.join(report) + '\n')
