import argparse
import json
import pickle
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import cv2
import numpy as np
import winsound

INDEX_PATH = "data/orb_index.pkl"
ID_MAP_PATH = "data/id_map.json"
EVENTS_LOG_PATH = Path("data/scan_events.jsonl")

REVIEW_API = "http://127.0.0.1:8765/api/latest_scan"
ENGINE_API = "http://127.0.0.1:8765/api/scan"
PROMPT_API = "http://127.0.0.1:8765/api/prompt"

CAMERA_INDEX = 0
MAX_FRAME_FEATURES = 1500
RATIO_TEST = 0.72           # Lowe's ratio test (stricter = fewer false matches)
MIN_MATCHES = 25            # Raw good matches required before homography check
MIN_INLIERS = 15            # Geometrically consistent matches required to lock
LOCK_FRAMES = 3             # Consecutive frames agreeing before pushing
EMPTY_FRAMES_TO_RESET = 8   # Empty frames before clearing last_pushed_id
PROMPT_POLL_INTERVAL = 0.5  # Seconds between /api/prompt polls

MODE_AI_DRAW = "ai_draw"
MODE_PUBLIC_PLAY = "public_play"
MODE_REVIEW = "review"
STREAM_ADDRESS = ("127.0.0.1", 8766)
STREAM_FPS = 18

_beep_lock = threading.Lock()


def _play_beep(freq, duration):
    with _beep_lock:
        try:
            winsound.Beep(freq, duration)
        except Exception:
            pass


def play_ping(freq=1200, duration=200):
    thread = threading.Thread(target=_play_beep, args=(freq, duration), daemon=True)
    thread.start()
    return thread


def play_error_ping(capture_beep):
    capture_beep.join()
    play_ping(220, 450)


def load_id_map():
    path = Path(ID_MAP_PATH)
    if not path.exists():
        raise RuntimeError(f"Missing {ID_MAP_PATH}. Run build_id_map.py first.")
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def response_error(response_body):
    try:
        body = json.loads(response_body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        text = response_body.decode("utf-8", errors="replace").strip()
        lowered = text.casefold()
        return text if any(token in lowered for token in ("wrong", "deck", "duplicate", "error")) else None

    if not isinstance(body, dict):
        return None
    if body.get("error"):
        return str(body["error"])
    if body.get("ok") is False or body.get("accepted") is False:
        return "rejected"
    if body.get("ignored") is True:
        return "wrong_deck"
    warning = body.get("warning")
    if warning and any(token in str(warning).casefold() for token in ("wrong", "deck")):
        return str(warning)
    return None


def post_json(url, payload_dict):
    payload = json.dumps(payload_dict).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=1) as response:
            body = response.read()
            error = response_error(body)
            if response.status >= 400 or error:
                return False, error or f"HTTP {response.status}"
            return True, None
    except urllib.error.HTTPError as error:
        detail = response_error(error.read())
        detail = detail or f"HTTP {error.code}"
        print(f"PUSH REJECTED ({url}): {detail}")
        return False, detail
    except Exception as e:
        print(f"PUSH FAILED ({url}): {e}")
        return False, str(e)


def fetch_prompt():
    try:
        with urllib.request.urlopen(PROMPT_API, timeout=0.5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return data.get("prompt"), data.get("resetSeq")
    except Exception:
        return None, None


def start_prompt_poller(shared_state, lock, stop_event):
    def _poll():
        while not stop_event.is_set():
            prompt, reset_seq = fetch_prompt()
            with lock:
                shared_state["prompt"] = prompt
                if reset_seq is not None:
                    shared_state["reset_seq"] = reset_seq
            stop_event.wait(PROMPT_POLL_INTERVAL)

    t = threading.Thread(target=_poll, daemon=True)
    t.start()
    return t


def append_event(event):
    EVENTS_LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(EVENTS_LOG_PATH, "a", encoding="utf-8") as f:
        f.write(json.dumps(event, ensure_ascii=False) + "\n")


def emit_scan(mode, card_id, card_name, score, id_map, ai_draw_count, used_card_ids):
    mapped = id_map.get(str(card_id))
    scanner_id = str(card_id)
    capture_freq, capture_duration = (1200, 200) if mode == MODE_REVIEW else (
        (880, 200) if mode == MODE_AI_DRAW else (1000, 200)
    )
    capture_beep = play_ping(capture_freq, capture_duration)

    if scanner_id in used_card_ids:
        print("Scan rejected: this card was already used.")
        play_error_ping(capture_beep)
        return ai_draw_count

    if mode == MODE_REVIEW:
        ok, error = post_json(REVIEW_API, {"id": card_id, "score": int(score)})
        if not ok:
            print(f"REVIEW REJECTED: {error}")
            play_error_ping(capture_beep)
            return ai_draw_count
        used_card_ids.add(scanner_id)
        print(f"[REVIEW] Locked #{card_id} {card_name} (inliers: {score})")
        return ai_draw_count

    if not mapped:
        print(f"[{mode.upper()}] WARNING: Card #{card_id} missing from id_map.json")
        play_error_ping(capture_beep)
        return ai_draw_count

    event = {
        "mode": mode,
        "scanner_id": str(card_id),
        "engine_id": mapped["engine_id"],
        "engine_kind": mapped["engine_kind"],
        "score": int(score),
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }

    ok, error = post_json(ENGINE_API, event)
    if not ok:
        print("Scan rejected by bridge." if mode == MODE_AI_DRAW else f"Scan rejected by bridge: {error}")
        play_error_ping(capture_beep)
        return ai_draw_count

    append_event(event)
    used_card_ids.add(scanner_id)

    if mode == MODE_AI_DRAW:
        ai_draw_count += 1
        # Blind log: never print card name or IDs in ai_draw mode
        print(f"[AI DRAW] Recorded draw #{ai_draw_count} ({mapped['engine_kind']})")
    else:
        print(f"[PUBLIC PLAY] #{card_id} {card_name} -> {mapped['engine_id']} (inliers: {score})")

    return ai_draw_count


def create_stream_handler(frame_state, frame_condition, stop_event):
    class MJPEGStreamHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            if self.path.partition("?")[0] != "/stream":
                self.send_error(404)
                return

            self.send_response(200)
            self.send_header(
                "Content-Type",
                "multipart/x-mixed-replace; boundary=frame",
            )
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()

            sequence = 0
            frame_interval = 1.0 / STREAM_FPS
            last_sent = 0.0
            try:
                while not stop_event.is_set():
                    with frame_condition:
                        frame_condition.wait_for(
                            lambda: (
                                frame_state["sequence"] != sequence
                                or stop_event.is_set()
                            )
                        )
                        if stop_event.is_set():
                            break
                        jpeg = frame_state["jpeg"]
                        sequence = frame_state["sequence"]

                    delay = frame_interval - (time.monotonic() - last_sent)
                    if delay > 0:
                        stop_event.wait(delay)
                        if stop_event.is_set():
                            break

                    self.wfile.write(
                        b"--frame\r\n"
                        b"Content-Type: image/jpeg\r\n"
                        + f"Content-Length: {len(jpeg)}\r\n\r\n".encode("ascii")
                        + jpeg
                        + b"\r\n"
                    )
                    self.wfile.flush()
                    last_sent = time.monotonic()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                self.close_connection = True

        def log_message(self, format, *args):
            pass

    return MJPEGStreamHandler


def main():
    parser = argparse.ArgumentParser(description="WotR 2E webcam card scanner")
    parser.add_argument(
        "--headless",
        action="store_true",
        help="Run without opening an OpenCV window",
    )
    args = parser.parse_args()

    with open(INDEX_PATH, "rb") as f:
        index = pickle.load(f)

    if index and "points" not in index[0]:
        raise RuntimeError(
            "data/orb_index.pkl is missing 'points'. "
            "Add '\"points\": [kp_i.pt for kp_i in kp],' to build_card_index.py and re-run it."
        )

    id_map = load_id_map()
    orb = cv2.ORB_create(nfeatures=MAX_FRAME_FEATURES)
    bf = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=False)

    cap = cv2.VideoCapture(CAMERA_INDEX)
    if not cap.isOpened():
        raise RuntimeError(f"Could not open webcam index {CAMERA_INDEX}")

    mode = MODE_AI_DRAW
    ai_draw_count = 0
    used_card_ids: set[str] = set()
    streak_id = None
    streak_count = 0
    empty_frames = 0
    last_pushed_id = None
    last_prompt_id = None
    last_reset_seq = None

    shared_state = {"prompt": None, "reset_seq": None}
    state_lock = threading.Lock()
    stop_event = threading.Event()
    start_prompt_poller(shared_state, state_lock, stop_event)

    frame_state = {"jpeg": None, "sequence": 0}
    frame_condition = threading.Condition()
    stream_server = None
    stream_thread = None
    try:
        stream_server = ThreadingHTTPServer(
            STREAM_ADDRESS,
            create_stream_handler(frame_state, frame_condition, stop_event),
        )
        stream_server.daemon_threads = True
        stream_thread = threading.Thread(
            target=stream_server.serve_forever,
            kwargs={"poll_interval": 0.2},
            daemon=True,
        )
        stream_thread.start()

        print("Webcam scanner running.")
        print(f"  MJPEG stream: http://{STREAM_ADDRESS[0]}:{STREAM_ADDRESS[1]}/stream")
        print("  Auto-follows bridge prompts from GET /api/prompt when active.")
        print("  [1] ai_draw (blind)   [2] public_play (open)   [3] review")
        print("  [r] start a new scan session   [q] quit")
        if args.headless:
            print("  Headless mode: press Ctrl+C to quit; keyboard controls are disabled.")

        while True:
            ok, frame = cap.read()
            if not ok:
                break

            with state_lock:
                prompt = shared_state["prompt"]
                reset_seq = shared_state["reset_seq"]

            if reset_seq is not None:
                if last_reset_seq is None:
                    last_reset_seq = reset_seq
                elif reset_seq != last_reset_seq:
                    last_reset_seq = reset_seq
                    used_card_ids.clear()
                    last_pushed_id = None
                    streak_id = None
                    streak_count = 0
                    empty_frames = 0
                    ai_draw_count = 0
                    last_prompt_id = None
                    print(f"Bridge reset (seq {reset_seq}): cleared previously used card IDs.")

            prompt_text = ""
            if isinstance(prompt, dict) and prompt.get("kind") == "scan_card":
                pid = prompt.get("id")
                step = prompt.get("step", "")
                label = prompt.get("label", "")
                prompt_text = f"{step} {label}".strip()
                target_mode = MODE_AI_DRAW if prompt.get("blind") else MODE_PUBLIC_PLAY
                if pid != last_prompt_id:
                    last_prompt_id = pid
                    mode = target_mode
                    last_pushed_id = None
                    streak_id = None
                    streak_count = 0
                    empty_frames = 0
            else:
                last_prompt_id = None

            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            kp_f, des_f = orb.detectAndCompute(gray, None)

            best_card = None
            best_inliers = 0
            best_raw = 0

            if des_f is not None and len(des_f) >= 2:
                for entry in index:
                    matches = bf.knnMatch(des_f, entry["descriptors"], k=2)
                    good = []
                    for pair in matches:
                        if len(pair) == 2:
                            m, n = pair
                            if m.distance < RATIO_TEST * n.distance:
                                good.append(m)

                    if len(good) > best_raw:
                        best_raw = len(good)

                    if len(good) < MIN_MATCHES or len(good) <= best_inliers:
                        continue

                    src_pts = np.float32([entry["points"][m.trainIdx] for m in good]).reshape(-1, 1, 2)
                    dst_pts = np.float32([kp_f[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
                    _, mask = cv2.findHomography(src_pts, dst_pts, cv2.RANSAC, 5.0)
                    inliers = int(mask.ravel().sum()) if mask is not None else 0

                    if inliers >= MIN_INLIERS and inliers > best_inliers:
                        best_inliers = inliers
                        best_card = entry

            locked = False
            if best_card and best_inliers >= MIN_INLIERS:
                empty_frames = 0
                if best_card["id"] == streak_id:
                    streak_count += 1
                else:
                    streak_id = best_card["id"]
                    streak_count = 1

                if streak_count >= LOCK_FRAMES:
                    locked = True
                    if best_card["id"] != last_pushed_id:
                        ai_draw_count = emit_scan(
                            mode,
                            best_card["id"],
                            best_card["name"],
                            best_inliers,
                            id_map,
                            ai_draw_count,
                            used_card_ids,
                        )
                        last_pushed_id = best_card["id"]
            else:
                streak_id = None
                streak_count = 0
                empty_frames += 1
                if empty_frames >= EMPTY_FRAMES_TO_RESET:
                    last_pushed_id = None

            # Build display frame (masked in ai_draw mode so you never spoil the AI's card)
            if mode == MODE_AI_DRAW:
                display = np.zeros_like(frame)
                header = f"MODE: AI DRAW (BLIND) | Recorded: {ai_draw_count}"
                if locked:
                    status = f"LOCKED (hidden) - draw #{ai_draw_count}"
                    color = (0, 230, 80)
                elif best_card:
                    status = f"Holding steady... (inliers: {best_inliers})"
                    color = (0, 200, 255)
                else:
                    status = f"Waiting for card... (best raw: {best_raw})"
                    color = (180, 180, 180)
            else:
                display = frame
                header = f"MODE: {mode.upper()}"
                if locked and best_card:
                    status = f"LOCKED: #{best_card['id']} {best_card['name']} (inliers: {best_inliers})"
                    color = (0, 230, 80)
                elif best_card:
                    status = f"Candidate: #{best_card['id']} {best_card['name']} (inliers: {best_inliers})"
                    color = (0, 200, 255)
                else:
                    status = f"Scanning... (best raw: {best_raw}, inliers: {best_inliers})"
                    color = (180, 180, 180)

            y_offset = 30
            if prompt_text:
                cv2.putText(display, f"PROMPT: {prompt_text}", (14, y_offset), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (80, 220, 255), 2, cv2.LINE_AA)
                y_offset += 30
            cv2.putText(display, header, (14, y_offset), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 255, 255), 2, cv2.LINE_AA)
            cv2.putText(display, status, (14, y_offset + 32), cv2.FONT_HERSHEY_SIMPLEX, 0.62, color, 2, cv2.LINE_AA)

            encoded, jpeg = cv2.imencode(
                ".jpg",
                display,
                [cv2.IMWRITE_JPEG_QUALITY, 80],
            )
            if not encoded:
                raise RuntimeError("Could not JPEG-encode the webcam display frame")
            with frame_condition:
                frame_state["jpeg"] = jpeg.tobytes()
                frame_state["sequence"] += 1
                frame_condition.notify_all()

            if not args.headless:
                cv2.imshow("WotR 2E Card Scanner", display)
                key = cv2.waitKey(1) & 0xFF
                if key == ord("q"):
                    break
                elif key == ord("r"):
                    used_card_ids.clear()
                    last_pushed_id = None
                    streak_id = None
                    streak_count = 0
                    empty_frames = 0
                    ai_draw_count = 0
                    print("New scan session: cleared previously used card IDs.")
                elif key == ord("1"):
                    mode = MODE_AI_DRAW
                    last_pushed_id = None
                    print("Switched to mode: ai_draw (blind)")
                elif key == ord("2"):
                    mode = MODE_PUBLIC_PLAY
                    last_pushed_id = None
                    print("Switched to mode: public_play (open)")
                elif key == ord("3"):
                    mode = MODE_REVIEW
                    last_pushed_id = None
                    print("Switched to mode: review")
    finally:
        stop_event.set()
        with frame_condition:
            frame_condition.notify_all()
        if stream_server is not None:
            if stream_thread is not None and stream_thread.is_alive():
                stream_server.shutdown()
            stream_server.server_close()
        if stream_thread is not None and stream_thread.ident is not None:
            stream_thread.join()
        cap.release()
        if not args.headless:
            cv2.destroyAllWindows()


if __name__ == "__main__":
    main()