//! Where the window was when it was last used, so that the next launch opens it there.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::Duration;

const FILE: &str = "window.json";
/// Moving a window reports every step. Only the place where it comes to rest is written.
const REST: Duration = Duration::from_millis(300);
/// How much of the window a screen has to show, so that its title bar can be grabbed.
const VISIBLE_WIDTH: f32 = 200.;
const VISIBLE_HEIGHT: f32 = 60.;

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct WindowPlace {
    /// Where it goes back to when it is not full screen or maximized.
    pub rect: Rect,
    #[serde(default)]
    pub maximized: bool,
    #[serde(default)]
    pub fullscreen: bool,
}

impl WindowPlace {
    /// `None` when nothing usable was kept, or when no screen shows that place any more.
    pub fn load(data_dir: &Path, screens: &[Rect], smallest: (f32, f32)) -> Option<Self> {
        let place: Self = serde_json::from_slice(&std::fs::read(data_dir.join(FILE)).ok()?).ok()?;
        let Rect { x, y, width, height } = place.rect;
        if ![x, y, width, height].iter().all(|n| n.is_finite()) || width < smallest.0 || height < smallest.1 {
            return None;
        }
        screens
            .iter()
            .any(|s| {
                (x + width).min(s.x + s.width) - x.max(s.x) >= VISIBLE_WIDTH
                    // The title bar is at the top.
                    && y >= s.y - 1.
                    && s.y + s.height - y >= VISIBLE_HEIGHT
            })
            .then_some(place)
    }

    fn save(&self, data_dir: &Path) -> std::io::Result<()> {
        let next = data_dir.join(format!("{FILE}.tmp"));
        std::fs::write(&next, serde_json::to_vec(self)?)?;
        std::fs::rename(next, data_dir.join(FILE))
    }
}

/// Takes every place the window goes to, and writes the last one.
pub fn keeper(data_dir: PathBuf) -> Sender<WindowPlace> {
    let (sender, places) = channel();
    std::thread::spawn(move || keep(&data_dir, &places));
    sender
}

fn keep(data_dir: &Path, places: &Receiver<WindowPlace>) {
    while let Ok(mut place) = places.recv() {
        let ended = loop {
            match places.recv_timeout(REST) {
                Ok(next) => place = next,
                Err(err) => break err == RecvTimeoutError::Disconnected,
            }
        };
        // Without the file the window opens at its usual place.
        let _ = place.save(data_dir);
        if ended {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SMALLEST: (f32, f32) = (960., 600.);
    const SCREEN: Rect = Rect { x: 0., y: 25., width: 1512., height: 900. };
    /// Left of the first one.
    const SECOND: Rect = Rect { x: -1920., y: 0., width: 1920., height: 1080. };

    fn place(x: f32, y: f32, width: f32, height: f32) -> WindowPlace {
        WindowPlace { rect: Rect { x, y, width, height }, maximized: false, fullscreen: false }
    }

    #[test]
    fn the_last_place_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(WindowPlace::load(dir.path(), &[SCREEN], SMALLEST), None);
        let (sender, places) = channel();
        let last = WindowPlace { maximized: true, ..place(40., 60., 1200., 800.) };
        for step in [place(10., 30., 1200., 800.), last] {
            sender.send(step).unwrap();
        }
        drop(sender);
        keep(dir.path(), &places);
        assert_eq!(WindowPlace::load(dir.path(), &[SCREEN], SMALLEST), Some(last));
    }

    #[test]
    fn a_place_that_no_screen_shows_is_not_used() {
        let dir = tempfile::tempdir().unwrap();
        let opens = |at: WindowPlace, screens: &[Rect]| {
            at.save(dir.path()).unwrap();
            WindowPlace::load(dir.path(), screens, SMALLEST).is_some()
        };
        let left = place(-1800., 100., 1200., 800.);
        assert!(opens(left, &[SCREEN, SECOND]));
        assert!(!opens(left, &[SCREEN]));
        assert!(!opens(place(0., -400., 1200., 800.), &[SCREEN]));
        assert!(!opens(place(0., 900., 1200., 800.), &[SCREEN]));
        assert!(!opens(place(0., 30., 100., 100.), &[SCREEN]));
        std::fs::write(dir.path().join(FILE), "{").unwrap();
        assert_eq!(WindowPlace::load(dir.path(), &[SCREEN], SMALLEST), None);
    }
}
