//! A′ boundary probe: open a manifest through the same opener the media pool uses, then time
//! `video_frame` / `audio_stream` calls (sidecar decode + loopback IPC + plane construction), a
//! cooperative cancel and a reopen. Prints one JSON line.
//! Usage: aprime_probe <manifest.ffsrc> [reps=5]

use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use filmcraft_frame::PixelData;
use filmcraft_media::{FrameRequest, MediaError};
use serde_json::json;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let path = &args[1];
    let reps: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(5);
    let bytes: Arc<[u8]> = std::fs::read(path).expect("manifest").into();
    let t = Instant::now();
    let src = match filmcraft_aprime_ffsrc::opener("probe.ffsrc", bytes.clone()) {
        Some(Ok(s)) => s,
        Some(Err(e)) => {
            println!("{}", json!({"ok": false, "open_error": e.to_string()}));
            return;
        }
        None => {
            println!("{}", json!({"ok": false, "open_error": "not a manifest"}));
            return;
        }
    };
    let open_ms = t.elapsed().as_secs_f64() * 1e3;
    let info = src.info().clone();
    let v = info.video.clone().expect("video");
    let rate = v.frame_rate;
    let total = rate.frame_at(info.duration);
    let ms = |t: Instant| (t.elapsed().as_secs_f64() * 1e4).round() / 10.0;
    let frame = |n: i64| {
        let t = Instant::now();
        let r = src.video_frame(FrameRequest::full(rate.tick_of(n)));
        let el = ms(t);
        match r {
            Ok(f) => {
                let fmt = match &f.data {
                    PixelData::Yuv8 { chroma, .. } => format!("Yuv8 {}", chroma.label()),
                    PixelData::Yuv16 { chroma, bits, .. } => format!("Yuv16 {} {bits}bit", chroma.label()),
                    _ => "other".into(),
                };
                json!({"n": n, "ms": el, "fmt": fmt, "w": f.width, "h": f.height, "par": [f.par.0, f.par.1], "pts": f.pts.0, "pts_frame": rate.frame_at(f.pts), "matrix": format!("{:?}", f.color.matrix), "range": format!("{:?}", f.color.range)})
            }
            Err(e) => json!({"n": n, "ms": el, "error": e.to_string()}),
        }
    };
    // Sequence like the Node harness: start, mid, end, mid again (sidecar caches decoded frames).
    let mut runs = Vec::new();
    for _ in 0..reps {
        runs.push(json!([frame(0), frame(total / 2), frame(total - 1), frame(total / 2)]));
    }
    // Sequential read (what playback asks for): 120 frames from the middle, single thread.
    let t = Instant::now();
    let mut errs = 0;
    for n in total / 4..(total / 4 + 120).min(total) {
        if src.video_frame(FrameRequest::full(rate.tick_of(n))).is_err() {
            errs += 1;
        }
    }
    let seq_ms = ms(t);
    // Audio: 1 s of each stream at the middle.
    let mut audio = Vec::new();
    for (i, a) in info.audio_streams.iter().enumerate() {
        let t = Instant::now();
        let start = (info.duration.0 as f64 / 254_016_000_000.0 / 2.0 * a.sample_rate as f64) as i64;
        let r = src.audio_stream(i, start, a.sample_rate as usize, a.sample_rate);
        audio.push(json!({"stream": i, "ms": ms(t), "ok": r.is_ok(), "channels": r.as_ref().map(|b| b.channels.len()).unwrap_or(0), "err": r.err().map(|e| e.to_string())}));
    }
    // Cooperative cancel: flag raised from another thread 30 ms into a far seek.
    let flag = Arc::new(AtomicBool::new(false));
    let f2 = flag.clone();
    let raiser = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(30));
        f2.store(true, std::sync::atomic::Ordering::Relaxed);
        Instant::now()
    });
    let far = (total * 3 / 4).max(1);
    let r = filmcraft_media::cancel::with_cancel(&flag, || src.video_frame(FrameRequest::full(rate.tick_of(far))));
    let returned = Instant::now();
    let raised = raiser.join().expect("thread");
    let cancel = json!({"cancelled": matches!(r, Err(MediaError::Cancelled)), "settle_ms": (returned.saturating_duration_since(raised).as_secs_f64() * 1e4).round() / 10.0, "result": r.err().map(|e| e.to_string())});
    let after_cancel = frame(far);
    println!(
        "{}",
        json!({"ok": true, "open_ms": (open_ms * 10.0).round() / 10.0, "info": {"name": info.name, "w": v.width, "h": v.height, "rate": [rate.num, rate.den], "par": [v.par.0, v.par.1], "pixel_format": v.pixel_format, "codec": v.codec, "color": format!("{:?}", v.color), "start_timecode": info.start_timecode, "frames": total, "audio_streams": info.audio_streams.len()}, "runs": runs, "sequential_120": {"ms": seq_ms, "fps": (120.0 / (seq_ms / 1e3) * 10.0).round() / 10.0, "errors": errs}, "audio": audio, "cancel": cancel, "after_cancel": after_cancel})
    );
}
