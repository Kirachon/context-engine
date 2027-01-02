"""Conventional template-path hypotheses, derived only from a verified source line.

No I/O, no evaluation, no recursive scans, no general-purpose path expansion.
The returned finite list is a private search filter, not evidence of existence.
"""
import re
from pathlib import PurePosixPath
TAILS=('.blade.php','.html.twig','.html','.htm','.twig','.ejs','.hbs','.handlebars','.pug','.jade','.erb','.jsp')
# This recognizes ordinary literal call sites, not dynamic template expressions.
# A string/comment may still resemble a call; never use it to prove execution.
LITERAL=r"(?P<q>['\"])(?P<name>[A-Za-z0-9_][A-Za-z0-9_./-]{0,179})(?P=q)(?=\s*[,\)\}%]|\s*$)"
PATTERNS=(
 ('blade', re.compile(r"(?:(?<![.\w])view\s*\(|\bView::make\s*\(|@(?:include(?:If|When|Unless|First)?|extends|component)\s*\()\s*"+LITERAL)),
 ('twig', re.compile(r"(?:(?:\$this->|\bthis\.)render\s*\(|\b(?:renderView|renderBlock)\s*\()\s*"+LITERAL)),
 ('html', re.compile(r"(?:(?<!\w)(?:render_template|render_to_string)\s*\(|(?<!\w)render\s*\(\s*(?:request|req)\s*,)\s*"+LITERAL)),
 ('node', re.compile(r"\b(?:res|response|reply)\.(?:render|view)\s*\(\s*"+LITERAL)),
 ('literal', re.compile(r"{%\s*(?:include|extends|import|from)\s+"+LITERAL)),
)
def hypotheses(source,line,reference):
    """Return up to 12 (exact) safe template path candidates, or an empty list."""
    if not isinstance(reference,str) or not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_./-]{0,179}',reference):return []
    if any(not re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]*',p) or p in ('.','..') or p.endswith('.') for p in reference.split('/')):return []
    ext=next((e for e in TAILS if reference.endswith(e)),None)
    out=[];anc=[str(p) for p in PurePosixPath(source).parents if str(p)!='.' and all(re.fullmatch(r'[A-Za-z0-9_-]+',x) for x in p.parts)]
    for family,rx in PATTERNS:
        if not any(m['name']==reference for m in rx.finditer(line)):continue
        if family=='blade':
            if ext and ext!='.blade.php':continue
            name=reference if ext else reference.replace('.','/')+'.blade.php';roots=['resources/views','views'];names=[name] if ext else [name, name.removesuffix('.blade.php')+'.php']
            # Modular Laravel apps can put app/controllers below a package root.
            anc=[p for p in anc if not any(x.lower() in ('app','http','controllers','controller') for x in p.split('/'))]
        elif family=='twig':
            if not ext:continue
            roots=['templates','views'];names=[reference]
        elif family=='html':
            if not ext:continue
            roots=['templates'];names=[reference]
        elif family=='node':
            roots=['views','templates'];names=[reference] if ext else [reference+e for e in ('.ejs','.hbs','.pug','.html')]
        else:
            if not ext:continue
            roots=['templates','views','resources/views'];names=[reference]
        # For a reference already starting at a recognized conventional root,
        # the direct exact candidate remains lookup-only; never a direct read.
        for n in names:
            if any(n.startswith(r+'/') for r in roots):
                out.append(n)
        for prefix in ['']+anc[:4]:
            for r in roots:
                for n in names:
                    base=r+'/'+n
                    out.append(prefix+'/'+base if prefix else base)
        return list(dict.fromkeys(out))[:12]
    return []
