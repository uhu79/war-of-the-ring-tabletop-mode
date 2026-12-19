import json
import os
import pickle
import cv2

DB_PATH = "data/cards_db.json"
OUT_PATH = "data/orb_index.pkl"
MAX_FEATURES = 1200


def main():
    with open(DB_PATH, "r", encoding="utf-8") as f:
        cards = json.load(f)

    orb = cv2.ORB_create(nfeatures=MAX_FEATURES)
    index = []

    for c in cards:
        path = c["file"]
        if not os.path.exists(path):
            print(f"MISSING: {path}")
            continue

        img = cv2.imread(path, cv2.IMREAD_GRAYSCALE)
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
            "points": [kp_i.pt for kp_i in kp],
            "descriptors": des,
        })

    os.makedirs("data", exist_ok=True)
    with open(OUT_PATH, "wb") as f:
        pickle.dump(index, f)

    print(f"Indexed {len(index)}/{len(cards)} cards -> {OUT_PATH}")


if __name__ == "__main__":
    main()