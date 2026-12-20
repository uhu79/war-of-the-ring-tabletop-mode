import json
import pickle
from pathlib import Path

import cv2

ROOT = Path(__file__).resolve().parent.parent
CARDS_PATH = ROOT / "assets" / "event-cards.json"
CROPS_PATH = ROOT / "tmp_cards" / "event"
OUT_PATH = Path(__file__).resolve().parent / "data" / "orb_index.pkl"
MAX_FEATURES = 1200


def main():
    with open(CARDS_PATH, "r", encoding="utf-8") as f:
        cards = json.load(f)["cards"]

    orb = cv2.ORB_create(nfeatures=MAX_FEATURES)
    index = []

    for c in cards:
        path = CROPS_PATH / f"{c['id']}.png"
        if not path.exists():
            print(f"MISSING: {path}")
            continue

        img = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
        if img is None:
            print(f"UNREADABLE: {path}")
            continue

        # Slight downscale for faster, more consistent matching across webcam resolutions
        h, w = img.shape
        if w > 500:
            scale = 500.0 / w
            img = cv2.resize(img, (500, int(h * scale)), interpolation=cv2.INTER_AREA)

        kp, des = orb.detectAndCompute(img, None)
        if des is None or len(des) == 0:
            print(f"NO FEATURES: {c['name']} ({path})")
            continue

        index.append({
            "id": c["id"],
            "name": c["name"],
            "kind": "event",
            "points": [kp_i.pt for kp_i in kp],
            "descriptors": des,
        })

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(OUT_PATH, "wb") as f:
        pickle.dump(index, f)

    print(f"Indexed {len(index)}/{len(cards)} cards -> {OUT_PATH}")


if __name__ == "__main__":
    main()