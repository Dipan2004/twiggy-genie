import json,math,sys,itertools,statistics
D=sys.argv[1]
R={r['id']:r for r in json.load(open(f'{D}/restaurants.json'))}
dishes=json.load(open(f'{D}/dishes.json'))
def hav(a,b,c,d):
    p=math.pi/180; x=math.sin((c-a)*p/2)**2+math.cos(a*p)*math.cos(c*p)*math.sin((d-b)*p/2)**2
    return 12742*math.asin(math.sqrt(x))
city='Bengaluru'
rs=[r for r in R.values() if r['city']==city]
cen=(statistics.mean(r['lat'] for r in rs),statistics.mean(r['lng'] for r in rs))
print('city restaurants',len(rs),'open',sum(r['is_open'] for r in rs),'centroid',cen)
# delivery points: centroid, and each restaurant's location as sampled "address" (spread)
pts={'centroid':[cen],'rest_locs':[(r['lat'],r['lng']) for r in rs]}
# base eligibility excluding ETA & spice: veg, no peanut, open, bengaluru, price<=300
base=[d for d in dishes if R[d['restaurant_id']]['city']==city and R[d['restaurant_id']]['is_open']
      and d['veg_type']=='veg' and 'peanut' not in d['allergens'] and d['price']<=300]
print('base (veg,no peanut declared,open,<=300):',len(base))
for th in (3,4):
    sp=[d for d in base if d['spice_level']>=th]
    print(f'spice>={th}:',len(sp))
    for ptn,P in pts.items():
        for speed in (20,25,30,40):
            for rf in (1.0,1.3):
                for buf in (0,3):
                    cnts=[]
                    for p in P:
                        n=0
                        for d in sp:
                            r=R[d['restaurant_id']]
                            eta=d['prep_minutes']+hav(r['lat'],r['lng'],*p)*rf/speed*60+buf
                            n+= eta<=30
                        cnts.append(n)
                    print(f'  th{th} {ptn:10s} v={speed} rf={rf} buf={buf}: mean_eligible={statistics.mean(cnts):.1f} min={min(cnts)} max={max(cnts)}')
# distance + prep distribution
ds=[hav(r['lat'],r['lng'],*cen) for r in rs]
print('dist to centroid km: min %.1f med %.1f max %.1f'%(min(ds),statistics.median(ds),max(ds)))
pm=[d['prep_minutes'] for d in dishes]; print('prep min/med/max',min(pm),statistics.median(pm),max(pm))
