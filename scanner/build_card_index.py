import json
import pickle
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
CARDS_PATH = ROOT / "assets" / "event-cards.json"
CROPS_PATH = ROOT / "tmp_cards" / "event"
OUT_PATH = Path(__file__).resolve().parent / "data" / "orb_index.pkl"
MAX_FEATURES = 1200

# Focus ORB on the unique title bar + artwork area, ignoring boilerplate rules text and outer borders.
ROI_TOP_FRAC = 0.04     # Trim top outer border
ROI_BOTTOM_FRAC = 0.56  # Keep title + artwork, drop bottom event/combat text box
ROI_SIDE_FRAC = 0.06    # Trim left/right shared borders


def build_roi_mask(height: int, width: int) -> np.ndarray:
    mask = np.zeros((height, width), dtype=np.uint8)
    y0 = int(height * ROI_TOP_FRAC)
    y1 = int(height * ROI_BOTTOM_FRAC)
    x0 = int(width * ROI_SIDE_FRAC)
    x1 = int(width * (1.0 - ROI_SIDE_FRAC))
    mask[y0:y1, x0:x1] = 255
    return mask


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
            h, w = img.shape

        mask = build_roi_mask(h, w)
        kp, des = orb.detectAndCompute(img, mask)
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