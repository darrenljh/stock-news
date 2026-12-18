"""Text preprocessing for the Stock News sentence model.

Must match tokens()/features() in src/sentiment.js exactly (parity_test.py checks this).
Finance-aware: keeps negations, numbers become __num__, cashtags become __ticker__,
no stopword removal (default lists delete 'not', 'no', 'never').
"""
import re
import unicodedata

NEGATORS = {"not", "no", "never", "without", "cannot", "none", "nor", "neither"}
PUNCT = {".", ",", ";", ":", "!", "?"}
_TOKEN = re.compile(r"__[a-z]+__|[a-z]+(?:'[a-z]+)?|[%$.,;:!?]")


def tokens(text: str) -> list[str]:
    s = unicodedata.normalize("NFKC", str(text or ""))
    s = re.sub("[\u2018\u2019\u02bc]", "'", s).lower()
    s = s.replace("won't", "will not").replace("can't", "can not")
    s = re.sub(r"n't\b", " not", s)
    s = re.sub(r"\$[a-z]{1,5}\b", " __ticker__ ", s)
    s = re.sub(r"\d[\d,]*(?:\.\d+)?", " __num__ ", s)
    out, neg = [], False
    for t in _TOKEN.findall(s):
        if t in PUNCT:
            neg = False
            continue
        if t in NEGATORS:
            out.append(t)
            neg = True
            continue
        out.append(t + "_neg" if neg else t)
    return out


def features(text: str) -> list[str]:
    t = tokens(text)
    return t + [t[i] + " " + t[i + 1] for i in range(len(t) - 1)]
