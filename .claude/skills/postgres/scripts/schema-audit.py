#!/usr/bin/env python3
"""Static audit of db/migrations: tenant tables without RLS/force/policy, FK columns without any index,
timestamp without time zone, varchar, and global unique constraints on tenant tables.
Heuristic (regex over SQL) — confirm each hit by reading the migration. Usage: python3 schema-audit.py [repo_root]"""
import glob, os, re, sys

root = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), '../../../..')
sql = "\n".join(open(f).read() for f in sorted(glob.glob(os.path.join(root, 'db/migrations/*.sql'))))
low = sql.lower()
tables = {m.group(1): m.group(2) for m in re.finditer(r'create table (?:if not exists )?(\w+)\s*\((.*?)\n\);', sql, re.S | re.I)}
indexes = re.findall(r'create (?:unique )?index[^;]*? on (\w+)\s*(?:using \w+\s*)?\(([^;]*?)\)\s*(?:where[^;]*)?;', sql, re.I)
# tables covered by the RLS foreach loop in 0002 (array of names)
loop_tables = set(re.findall(r"'(\w+)'", " ".join(re.findall(r'array\s*\[(.*?)\]', sql, re.S | re.I))))

def rls(t):
    return {
        'enable': t in loop_tables or f'alter table {t} enable row level security' in low,
        'force': t in loop_tables or f'alter table {t} force row level security' in low,
        'policy': t in loop_tables or re.search(rf'create policy \w+ on {t}\b', low) is not None,
    }

problems = 0
print(f"{len(tables)} tables")
for t, body in tables.items():
    tenant_owned = re.search(r'^\s*tenant_id\s+uuid', body, re.M | re.I) is not None
    if tenant_owned:
        r = rls(t)
        miss = [k for k, v in r.items() if not v]
        if miss:
            problems += 1; print(f"RLS     {t}: missing {', '.join(miss)}")
        for u in re.findall(r'unique\s*\(([^)]*)\)', body, re.I):
            if 'tenant_id' not in u:
                print(f"UNIQUE  {t}: unique({u}) not scoped by tenant_id (intended?)")
    cons = re.findall(r'(?:unique|primary key)\s*\(([^)]*)\)', body, re.I)
    for line in body.split('\n'):
        m = re.match(r'\s*(\w+)\s+uuid[^,]*references\s+(\w+)', line, re.I)
        if not m or 'primary key' in line.lower():
            continue
        col, ref = m.groups()
        covered = any(it == t and re.search(rf'\b{col}\b', c) for it, c in indexes) or any(re.search(rf'\b{col}\b', c) for c in cons)
        if not covered:
            sev = 'FK-low ' if ref in ('users', 'tenants') else 'FK     '
            if sev.strip() == 'FK': problems += 1
            print(f"{sev} {t}.{col} -> {ref}: no index contains this column")
for m in re.finditer(r'\b(\w+)\s+timestamp\b(?!tz| with time zone)', sql, re.I):
    problems += 1; print(f"TYPE    {m.group(1)}: timestamp without time zone")
for m in re.finditer(r'\b(\w+)\s+varchar', sql, re.I):
    print(f"TYPE    {m.group(1)}: varchar (prefer text + check)")
print(f"\n{problems} problem(s) (FK-low and UNIQUE lines are informational)")
