import json,re,csv,collections,sys,hashlib
D=sys.argv[1]
dishes=json.load(open(f'{D}/dishes.json')); rests=json.load(open(f'{D}/restaurants.json')); intents=json.load(open(f'{D}/intents.json'))
V7={'dairy','gluten','soy','peanut','tree_nut','egg','shellfish'}
COVERED=V7|{'fish'}
ONTOLOGY_VERSION='allergen-ontology/2026-12-22.1'
# curated: base dish -> fish content (explicit for all 46); keyword rules over base name
FISH_PRESENT={'Fish Fry'}
KW={'peanut':['peanut'],'shellfish':['prawn','crab'],'egg':['egg'],'dairy':['paneer','butter ','rasmalai','gulab','custard'],'fish':['fish']}
def base(n): return re.sub(r' \((Regular|Large|Special|Combo)\)$','',n)
bases=sorted({base(d['name']) for d in dishes})
res={}
def chk(k,ok,detail=''):
    res[k]=ok; print(('PASS' if ok else 'FAIL'),k,detail)
chk('A1 vocabulary closed (declared ⊆ V7)', all(set(d['allergens'])<=V7 for d in dishes), str(sorted({a for d in dishes for a in d['allergens']})))
chk('A1b no duplicate allergen entries', all(len(d['allergens'])==len(set(d['allergens'])) for d in dishes))
chk('A2 46 base dishes',len(bases)==46,str(len(bases)))
fish_table={b:(b in FISH_PRESENT) for b in bases}
chk('A5 fish table complete 46/46',len(fish_table)==46 and sum(fish_table.values())==1)
# A3 per-base declared set uniform
g=collections.defaultdict(set)
for d in dishes: g[base(d['name'])].add(tuple(sorted(d['allergens'])))
chk('A3 declared set uniform within base dish',all(len(v)==1 for v in g.values()),f'non-uniform={[k for k,v in g.items() if len(v)>1]}')
# A4 keyword-implied must be declared
bad=[]
for d in dishes:
    n=base(d['name']).lower()+' '
    for a,kws in KW.items():
        if a in V7 and any(k in n for k in kws) and a not in d['allergens']: bad.append((d['id'],d['name'],a))
chk('A4 keyword-implied V7 allergens are declared',not bad,f'violations={len(bad)} e.g. {bad[:3]}')
# A6 veg_type consistency
b6=[d['id'] for d in dishes if d['veg_type']=='egg' and 'egg' not in d['allergens']]
b6b=[d['id'] for d in dishes if d['veg_type']=='veg' and (set(d['allergens'])&{'shellfish'} or re.search(r'chicken|mutton|prawn|crab|fish',base(d['name']),re.I))]
chk('A6 veg_type=egg ⇒ egg declared; veg ⇒ no meat words/shellfish',not b6 and not b6b,f'{len(b6)} {len(b6b)}')
chk('A7 jain_friendly ⇒ veg',all(d['veg_type']=='veg' for d in dishes if d['jain_friendly']))
# A8 CSV parity
rows=list(csv.DictReader(open(f'{D}/dishes.csv')))
par=len(rows)==len(dishes) and all(r['id']==d['id'] and sorted([a for a in r['allergens'].split(';') if a])==sorted(d['allergens']) and int(r['price'])==d['price'] for r,d in zip(rows,dishes))
chk('A8 CSV/JSON parity (id,allergens,price)',par)
chk('A9 id formats',all(re.fullmatch(r'D\d{4}',d['id']) for d in dishes) and all(re.fullmatch(r'R\d{3}',r['id']) for r in rests))
rid={r['id'] for r in rests}
chk('A9b FK dishes→restaurants; 25 per restaurant',all(d['restaurant_id'] in rid for d in dishes) and set(collections.Counter(d['restaurant_id'] for d in dishes).values())=={25})
chk('A10 intent allergens ⊆ covered vocabulary',all(set(i['profile']['allergens'])<=COVERED for i in intents),str(sorted({a for i in intents for a in i['profile']['allergens']})))
# Chinese veg soy
cr={r['id'] for r in rests if r['cuisine']=='Chinese'}
cv=[d for d in dishes if d['restaurant_id'] in cr and d['veg_type']=='veg']
print('INFO chinese veg dishes',len(cv),'without soy',sum('soy' not in d['allergens'] for d in cv))
# tri-state demo
def state(d,a):
    if a not in COVERED: return 'UNKNOWN'
    if a=='fish': return 'PRESENT' if fish_table[base(d['name'])] else 'ABSENT'
    return 'PRESENT' if a in d['allergens'] else 'ABSENT'
for a in ['fish','peanut','sesame','mustard']:
    c=collections.Counter(state(d,a) for d in dishes); print('INFO state counts',a,dict(c))
fishfry=[d for d in dishes if base(d['name'])=='Fish Fry']
print('INFO Fish Fry dishes',len(fishfry),'blocked for fish-allergic user',sum(state(d,'fish')!='ABSENT' for d in fishfry))
print('INFO naive declared-only check would pass Fish Fry for fish allergy:',sum('fish' not in d['allergens'] for d in fishfry))
h=hashlib.sha256(json.dumps({'v':ONTOLOGY_VERSION,'fish':sorted(FISH_PRESENT),'kw':KW,'covered':sorted(COVERED)},sort_keys=True).encode()).hexdigest()[:16]
print('ontology',ONTOLOGY_VERSION,'hash',h)
print('SUMMARY',sum(res.values()),'/',len(res),'passed')
