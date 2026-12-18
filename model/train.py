"""Train the Stock News sentence model and export it for the Worker.

Usage (from the repo root):
    python model/train.py --data path/to/phrasebank.csv [--labels exported_labels.json] [--out src/model.json]

Data:
  * Financial PhraseBank: CSV with columns (Sentence, Sentiment) or (sentence, label), or the original
    "Sentences_AllAgree.txt" format ("sentence@label"). Licence CC BY-NC-SA 3.0: fine for personal use.
  * Optional: Stock News labels exported from your server (GET /api/export). Your own corrections are
    used as a separate, real-world test set; AI labels can be added to training with --use-ai.

Model: TF-IDF (unigrams + bigrams, sublinear tf) + multinomial logistic regression.
Selection: 5-fold stratified CV on macro-F1, comparing class_weight=None vs "balanced"
(class weighting only; no resampling stacked on top). The test split is untouched until the end.
"""
import argparse
import json
import re
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import accuracy_score, classification_report, confusion_matrix, f1_score
from sklearn.model_selection import GridSearchCV, StratifiedKFold, train_test_split
from sklearn.pipeline import Pipeline

sys.path.insert(0, str(Path(__file__).parent))
from preprocess import features  # noqa: E402

CLASSES = ["negative", "neutral", "positive"]
NUM2LAB = {0: "negative", 1: "neutral", 2: "positive"}


def load_phrasebank(path: str) -> pd.DataFrame:
    p = Path(path)
    if p.suffix == ".txt":
        rows = []
        for enc in ("utf-8", "latin-1"):
            try:
                lines = p.read_text(encoding=enc).splitlines()
                break
            except UnicodeDecodeError:
                continue
        for line in lines:
            if "@" in line:
                s, lab = line.rsplit("@", 1)
                rows.append((s.strip(), lab.strip().lower()))
        df = pd.DataFrame(rows, columns=["text", "label"])
    else:
        df = None
        for enc in ("utf-8", "latin-1"):
            try:
                df = pd.read_csv(p, encoding=enc)
                break
            except UnicodeDecodeError:
                continue
        cols = {c.lower(): c for c in df.columns}
        if "sentence" in cols and ("sentiment" in cols or "label" in cols):
            df = df.rename(columns={cols["sentence"]: "text", cols.get("sentiment", cols.get("label")): "label"})
        elif len(df.columns) == 2:  # headerless Kaggle "all-data.csv": label,text
            first = df.columns.tolist()
            df = pd.read_csv(p, header=None, names=["label", "text"], encoding="latin-1")
            if df["label"].str.lower().isin(CLASSES).mean() < 0.5:
                df.columns = ["text", "label"]
        df = df[["text", "label"]]
        if pd.api.types.is_numeric_dtype(df["label"]):
            df["label"] = df["label"].map(NUM2LAB)
        df["label"] = df["label"].astype(str).str.lower().str.strip()
    df = df[df["label"].isin(CLASSES)].dropna()
    df["text"] = df["text"].astype(str).str.strip()
    df = df[df["text"].str.len() > 0]
    before = len(df)
    df = df.drop_duplicates(subset="text")  # de-duplicate BEFORE splitting (prevents train/test contamination)
    print(f"PhraseBank: {len(df)} rows ({before - len(df)} duplicates removed)")
    print(df["label"].value_counts().to_string())
    return df


def load_app_labels(path: str):
    """Rows from GET /api/export: [{x: text, tone, src}]"""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    rows = data["rows"] if isinstance(data, dict) else data
    df = pd.DataFrame(rows)
    if df.empty:
        return df, df
    df = df.rename(columns={"x": "text", "tone": "label"})
    df = df[df["label"].isin(CLASSES) & df["text"].astype(str).str.len().gt(0)]
    you = df[df["src"] == "you"][["text", "label"]].drop_duplicates("text")
    ai = df[df["src"] == "ai"][["text", "label"]].drop_duplicates("text")
    print(f"App labels: {len(you)} corrected by you, {len(ai)} labelled by AI")
    return you, ai


def report(name, y_true, y_pred):
    m = {
        "accuracy": round(accuracy_score(y_true, y_pred), 4),
        "macro_f1": round(f1_score(y_true, y_pred, average="macro"), 4),
    }
    rep = classification_report(y_true, y_pred, labels=CLASSES, output_dict=True, zero_division=0)
    m["negative_recall"] = round(rep["negative"]["recall"], 4)
    m["negative_f1"] = round(rep["negative"]["f1-score"], 4)
    m["n"] = int(len(y_true))
    cm = confusion_matrix(y_true, y_pred, labels=CLASSES)
    print(f"\n== {name} ==  n={m['n']}")
    print(classification_report(y_true, y_pred, labels=CLASSES, digits=3, zero_division=0))
    print("Confusion matrix (rows = true, cols = predicted):", CLASSES)
    print(cm)
    m["confusion"] = cm.tolist()
    return m


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--labels")
    ap.add_argument("--use-ai", action="store_true", help="add AI-labelled app headlines to training")
    ap.add_argument("--out", default="src/model.json")
    ap.add_argument("--max-features", type=int, default=25000)
    args = ap.parse_args()

    df = load_phrasebank(args.data)
    you = ai = pd.DataFrame(columns=["text", "label"])
    if args.labels:
        you, ai = load_app_labels(args.labels)

    X_tr, X_te, y_tr, y_te = train_test_split(df["text"], df["label"], test_size=0.2, stratify=df["label"], random_state=42)
    if args.use_ai and len(ai):
        ai = ai[~ai["text"].isin(set(X_te)) & ~ai["text"].isin(set(you["text"]))]
        X_tr = pd.concat([X_tr, ai["text"]]); y_tr = pd.concat([y_tr, ai["label"]])
        print(f"Training on {len(X_tr)} rows incl. {len(ai)} AI-labelled headlines")

    pipe = Pipeline([
        ("tfidf", TfidfVectorizer(analyzer=features, sublinear_tf=True, smooth_idf=True, norm="l2", lowercase=False)),
        ("clf", LogisticRegression(max_iter=3000)),
    ])
    grid = {
        "tfidf__min_df": [1, 2],
        "tfidf__max_features": [args.max_features],
        "clf__C": [1.0, 3.0, 10.0],
        "clf__class_weight": [None, "balanced"],
    }
    cv = StratifiedKFold(n_splits=5, shuffle=True, random_state=42)
    search = GridSearchCV(pipe, grid, scoring="f1_macro", cv=cv, n_jobs=-1)
    search.fit(X_tr, y_tr)
    print("\nBest CV macro-F1:", round(search.best_score_, 4), "params:", search.best_params_)
    best = search.best_estimator_

    metrics = {"phrasebank_test": report("PhraseBank held-out test", y_te, best.predict(X_te))}
    if len(you):
        metrics["your_corrections"] = report("Real Finnhub headlines you corrected", you["label"], best.predict(you["text"]))

    # Interpretability check: top features per class (tickers should NOT appear; __num__/_neg may).
    vec, clf = best.named_steps["tfidf"], best.named_steps["clf"]
    inv = {j: f for f, j in vec.vocabulary_.items()}
    top = {}
    for k, c in enumerate(clf.classes_):
        idx = np.argsort(clf.coef_[k])[-15:][::-1]
        top[c] = [inv[j] for j in idx]
        print(f"Top {c}:", ", ".join(top[c]))

    # Export every feature: pruning would change the L2 normalisation and break parity with the Worker.
    keep = np.arange(len(vec.idf_))
    remap = {int(j): i for i, j in enumerate(keep)}
    model = {
        "version": 1,
        "classes": list(clf.classes_),
        "vocab": {f: remap[j] for f, j in vec.vocabulary_.items() if j in remap},
        "idf": [round(float(vec.idf_[j]), 5) for j in keep],
        "coef": [[round(float(w), 5) for w in clf.coef_[k][keep]] for k in range(len(clf.classes_))],
        "intercept": [round(float(b), 5) for b in clf.intercept_],
        "params": {k: (v if not isinstance(v, float) else round(v, 4)) for k, v in search.best_params_.items()},
        "metrics": metrics,
        "top_features": top,
        "trained_on": {"phrasebank": int(len(df)), "ai_headlines": int(len(ai)) if args.use_ai else 0},
    }
    out = Path(args.out)
    out.write_text(json.dumps(model, separators=(",", ":")), encoding="utf-8")
    print(f"\nWrote {out} ({out.stat().st_size / 1024:.0f} KB, {len(keep)} features)")

    # Save a parity sample: JS must reproduce these probabilities.
    sample = list(X_te[:200])
    probs = best.predict_proba(sample)
    Path("model/parity_sample.json").write_text(json.dumps([
        {"text": t, "p": {c: round(float(probs[i][k]), 6) for k, c in enumerate(clf.classes_)}} for i, t in enumerate(sample)
    ]), encoding="utf-8")


if __name__ == "__main__":
    main()
