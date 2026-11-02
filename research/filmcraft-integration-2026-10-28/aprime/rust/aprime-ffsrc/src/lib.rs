//! A′ experiment (news-editor research, not upstream): a [`MediaSource`] whose pictures and sound
//! come from an external sidecar process (the news-editor Node engine: FFmpeg decode, optional
//! restoration chain) over loopback TCP, instead of FilmCraft's built-in demuxers and decoders.
//!
//! A small JSON manifest (`*.ffsrc`, first bytes `{"aprime_ffsrc":1`) names the sidecar address,
//! the source file and the mode. The connection token is read from the `APRIME_TOKEN` environment
//! variable, never from the manifest. Frames arrive as the source's own planar Y'CbCr (8-bit or
//! 10-bit in u16), so nothing is converted to RGB on the way. Field order, SAR, colour tags and
//! timecode are carried in [`MediaInfo`] where FilmCraft has a field for them and in the pixel
//! format label otherwise (FilmCraft frames have no field-order field).
//!
//! Errors are never hidden: a sidecar refusal becomes `MediaError::Unsupported`/`Decode`, which the
//! media pool shows as the unreadable slate and records as offline (`media.status`). Requests are
//! cooperative-cancellable: the reader polls [`filmcraft_media::cancel::cancelled`] and drops the
//! connection, which aborts the sidecar's work for it.

use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use filmcraft_color::{ColorInfo, Matrix, Primaries, Range, Transfer};
use filmcraft_frame::{AudioBuffer, Chroma, PixelData, VideoFrame};
use filmcraft_media::{AudioStreamInfo, FrameRequest, MediaError, MediaInfo, MediaKind, MediaSource, Result, SharedSource, VideoStreamInfo};
use filmcraft_time::{FrameRate, Tick};
use serde_json::{Value, json};

const MAGIC: &[u8] = br#"{"aprime_ffsrc":1"#;
const POLL: Duration = Duration::from_millis(20);
const MAX_HEAD: usize = 1 << 20;
const MAX_BODY: usize = 512 << 20;

struct Link {
    addr: String,
    token: String,
    idle: Mutex<Vec<TcpStream>>,
}

impl Link {
    fn connect(&self) -> Result<TcpStream> {
        let s = TcpStream::connect(&self.addr).map_err(|e| MediaError::Offline(format!("aprime sidecar {}: {e}", self.addr)))?;
        s.set_nodelay(true).ok();
        Ok(s)
    }
    fn take(&self) -> Result<TcpStream> {
        let pooled = self.idle.lock().map(|mut v| v.pop()).unwrap_or(None);
        match pooled {
            Some(s) => Ok(s),
            None => self.connect(),
        }
    }
    fn give(&self, s: TcpStream) {
        if let Ok(mut v) = self.idle.lock()
            && v.len() < 8
        {
            v.push(s);
        }
    }
    /// One request → (head, body). Cancellable while waiting: the connection is then dropped.
    fn call(&self, req: Value) -> Result<(Value, Vec<u8>)> {
        let mut s = self.take()?;
        let mut line = serde_json::to_vec(&{
            let mut r = req;
            r["token"] = json!(self.token);
            r
        })
        .map_err(|e| MediaError::Io(e.to_string()))?;
        line.push(b'\n');
        s.write_all(&line).map_err(|e| MediaError::Io(format!("aprime sidecar write: {e}")))?;
        s.set_read_timeout(Some(POLL)).ok();
        let mut len = [0u8; 4];
        read_full(&mut s, &mut len)?;
        let hl = u32::from_le_bytes(len) as usize;
        if hl > MAX_HEAD {
            return Err(MediaError::Decode("aprime sidecar: oversized header".into()));
        }
        let mut hb = vec![0u8; hl];
        read_full(&mut s, &mut hb)?;
        let head: Value = serde_json::from_slice(&hb).map_err(|e| MediaError::Decode(format!("aprime sidecar header: {e}")))?;
        let n = head["bytes"].as_u64().unwrap_or(0) as usize;
        if n > MAX_BODY {
            return Err(MediaError::Decode("aprime sidecar: oversized body".into()));
        }
        let mut body = vec![0u8; n];
        read_full(&mut s, &mut body)?;
        self.give(s);
        if head["ok"].as_bool() != Some(true) {
            let code = head["code"].as_str().unwrap_or("ERROR");
            let msg = format!("{code}: {}", head["error"].as_str().unwrap_or(""));
            return Err(match code {
                "CANCELLED" => MediaError::Cancelled,
                c if c.starts_with("UNSUPPORTED") || c == "RATE" => MediaError::Unsupported(msg),
                "NO_STREAM" => MediaError::NoStream("audio"),
                _ => MediaError::Decode(msg),
            });
        }
        Ok((head, body))
    }
}

/// Fill `buf`, polling the cooperative-cancel flag between reads.
fn read_full(s: &mut TcpStream, buf: &mut [u8]) -> Result<()> {
    let mut o = 0;
    while o < buf.len() {
        match s.read(&mut buf[o..]) {
            Ok(0) => return Err(MediaError::Io("aprime sidecar closed the connection".into())),
            Ok(n) => o += n,
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted) => {
                if filmcraft_media::cancel::cancelled() {
                    let _ = s.shutdown(std::net::Shutdown::Both);
                    return Err(MediaError::Cancelled);
                }
            }
            Err(e) => return Err(MediaError::Io(format!("aprime sidecar read: {e}"))),
        }
    }
    Ok(())
}

pub struct SidecarSource {
    link: Arc<Link>,
    handle: String,
    info: MediaInfo,
    rate: FrameRate,
    total: i64,
    chroma: Chroma,
    bits: u32,
    color: ColorInfo,
    par: (u32, u32),
    audio_rates: Vec<(u32, u32)>,
}

fn color_of(i: &Value, assume: Option<&str>) -> Result<ColorInfo> {
    let tag = i["color_space"].as_str();
    let matrix = match tag.or(assume) {
        Some("bt709") => Matrix::Bt709,
        Some("smpte170m") | Some("bt470bg") => Matrix::Bt601,
        Some("bt2020nc") => Matrix::Bt2020Ncl,
        Some(other) => return Err(MediaError::Unsupported(format!("colour matrix {other} not handled by the aprime source"))),
        // Untagged: never guess silently. The manifest must name a display assumption.
        None => return Err(MediaError::Unsupported("colour matrix not tagged; set display_color_assumption in the manifest".into())),
    };
    let primaries = match i["color_primaries"].as_str() {
        Some("bt470bg") => Primaries::Bt601_625,
        Some("smpte170m") => Primaries::Bt601_525,
        Some("bt2020") => Primaries::Bt2020,
        _ => Primaries::Bt709,
    };
    let transfer = match i["color_transfer"].as_str() {
        Some("smpte2084") | Some("arib-std-b67") => return Err(MediaError::Unsupported("HDR transfer not handled by the aprime source".into())),
        _ => Transfer::Bt709,
    };
    let range = match i["color_range"].as_str() {
        Some("pc") => Range::Full,
        _ => Range::Limited,
    };
    Ok(ColorInfo { matrix, transfer, primaries, range })
}

impl SidecarSource {
    pub fn open_manifest(name: &str, bytes: &[u8]) -> Result<Self> {
        let m: Value = serde_json::from_slice(bytes).map_err(|e| MediaError::Decode(format!("{name}: manifest: {e}")))?;
        let token = std::env::var("APRIME_TOKEN").map_err(|_| MediaError::Offline(format!("{name}: APRIME_TOKEN not set")))?;
        let link = Arc::new(Link { addr: m["sidecar"].as_str().unwrap_or("127.0.0.1:0").to_string(), token, idle: Mutex::new(Vec::new()) });
        let (head, _) = link.call(json!({"op": "open", "path": m["path"], "mode": m["mode"], "project": m["project"], "assume709": m["assume709"]}))?;
        let i = &head["info"];
        let rate = FrameRate { num: i["fps_num"].as_i64().unwrap_or(0), den: i["fps_den"].as_i64().unwrap_or(1) };
        if rate.num <= 0 || rate.den <= 0 {
            return Err(MediaError::Decode(format!("{name}: bad frame rate")));
        }
        let total = i["frames"].as_i64().unwrap_or(0);
        let chroma = match i["chroma"].as_str() {
            Some("420") => Chroma::C420,
            Some("422") => Chroma::C422,
            Some("444") => Chroma::C444,
            _ => return Err(MediaError::Unsupported(format!("{name}: pixel format {}", i["pix_fmt"]))),
        };
        let bits = i["bits"].as_u64().unwrap_or(8) as u32;
        let color = color_of(i, m["display_color_assumption"].as_str())?;
        let par = (i["par"][0].as_u64().unwrap_or(1) as u32, i["par"][1].as_u64().unwrap_or(1) as u32);
        let field = match (i["interlaced"].as_bool(), i["top_field_first"].as_bool()) {
            (Some(true), Some(true)) => "interlaced TFF (woven, shown as progressive)",
            (Some(true), _) => "interlaced BFF (woven, shown as progressive)",
            _ => "progressive",
        };
        // The sidecar converts the SMPTE string (drop-frame included, see timecode.mjs); a label it
        // can't read stays None rather than a guessed frame number.
        let tc = i["start_timecode_frames"].as_i64();
        let audio: Vec<AudioStreamInfo> = i["audio"]
            .as_array()
            .map(|a| a.iter().map(|s| AudioStreamInfo { sample_rate: s["sample_rate"].as_u64().unwrap_or(48000) as u32, channels: s["channels"].as_u64().unwrap_or(1) as u32, codec: format!("{} via sidecar", s["codec"].as_str().unwrap_or("?")), bits_per_sample: None }).collect())
            .unwrap_or_default();
        let audio_rates = audio.iter().map(|a| (a.sample_rate, a.channels)).collect();
        let info = MediaInfo {
            name: name.to_string(),
            kind: MediaKind::Movie,
            duration: rate.tick_of(total),
            video: Some(VideoStreamInfo {
                width: i["width"].as_u64().unwrap_or(0) as u32,
                height: i["height"].as_u64().unwrap_or(0) as u32,
                frame_rate: rate,
                par,
                codec: format!("{} via news-editor sidecar ({})", i["codec"].as_str().unwrap_or("?"), m["mode"].as_str().unwrap_or("orig")),
                pixel_format: format!("{} · {field}", i["pix_fmt"].as_str().unwrap_or("?")),
                color,
                has_alpha: false,
                bitrate: None,
                hdr: None,
            }),
            audio_streams: audio,
            container: "aprime-sidecar".into(),
            start_timecode: tc,
            file_size: None,
        };
        Ok(Self { link, handle: head["handle"].as_str().unwrap_or("").to_string(), info, rate, total, chroma, bits, color, par, audio_rates })
    }
}

impl MediaSource for SidecarSource {
    fn info(&self) -> &MediaInfo {
        &self.info
    }

    fn video_frame(&self, req: FrameRequest) -> Result<Arc<VideoFrame>> {
        let n = self.rate.frame_at(req.time.max(Tick::ZERO)).clamp(0, (self.total - 1).max(0));
        let (_, body) = self.link.call(json!({"op": "frame", "handle": self.handle, "n": n}))?;
        let v = self.info.video.as_ref().ok_or(MediaError::NoStream("video"))?;
        let (w, h) = (v.width as usize, v.height as usize);
        let (sx, sy) = self.chroma.shifts();
        let (cw, ch) = (w >> sx, h >> sy);
        let bpc = if self.bits > 8 { 2 } else { 1 };
        let need = (w * h + 2 * cw * ch) * bpc;
        if body.len() != need {
            return Err(MediaError::Decode(format!("aprime frame {n}: {} bytes, expected {need}", body.len())));
        }
        let data = if bpc == 1 {
            let y = body[..w * h].to_vec();
            let cb = body[w * h..w * h + cw * ch].to_vec();
            let cr = body[w * h + cw * ch..].to_vec();
            PixelData::Yuv8 { planes: [Arc::new(y), Arc::new(cb), Arc::new(cr)], chroma: self.chroma, alpha: None }
        } else {
            let all: Vec<u16> = body.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect();
            let y = all[..w * h].to_vec();
            let cb = all[w * h..w * h + cw * ch].to_vec();
            let cr = all[w * h + cw * ch..].to_vec();
            PixelData::Yuv16 { planes: [Arc::new(y), Arc::new(cb), Arc::new(cr)], chroma: self.chroma, bits: self.bits, alpha: None }
        };
        Ok(Arc::new(VideoFrame { width: w as u32, height: h as u32, data, color: self.color, par: self.par, pts: self.rate.tick_of(n) }))
    }

    fn audio(&self, start: i64, frames: usize, sample_rate: u32) -> Result<AudioBuffer> {
        self.audio_stream(0, start, frames, sample_rate)
    }

    fn audio_stream(&self, stream: usize, start: i64, frames: usize, sample_rate: u32) -> Result<AudioBuffer> {
        let &(rate, channels) = self.audio_rates.get(stream).ok_or(MediaError::NoStream("audio"))?;
        filmcraft_media::validate_audio_buffer_shape(channels as usize, frames)?;
        if rate != sample_rate {
            // The mixer asks at the project rate; this experiment only passes the source rate through.
            return Err(MediaError::Unsupported(format!("aprime audio: {rate} Hz source asked at {sample_rate} Hz")));
        }
        let (_, body) = self.link.call(json!({"op": "audio", "handle": self.handle, "stream": stream, "start": start, "frames": frames, "rate": sample_rate}))?;
        let f: Vec<f32> = body.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
        let channels = (0..channels as usize).map(|c| f[c * frames..(c + 1) * frames].to_vec()).collect();
        Ok(AudioBuffer { sample_rate, channels })
    }
}

/// Opener for the media pool: claims manifests that start with the magic bytes.
pub fn opener(name: &str, bytes: Arc<[u8]>) -> Option<Result<SharedSource>> {
    if !bytes.starts_with(MAGIC) {
        return None;
    }
    Some(SidecarSource::open_manifest(name, &bytes).map(|s| Arc::new(s) as SharedSource))
}
