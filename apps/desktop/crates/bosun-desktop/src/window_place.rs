//! Where the window was when it was last used, so that the next launch opens it there.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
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

/// A Mac says where a window is from the corner of the screen it is on, so a place needs its screen.
#[derive(Debug, Clone, PartialEq)]
pub struct Screen {
    pub id: Option<String>,
    pub rect: Rect,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct WindowPlace {
    /// The main one if it is not known.
    #[serde(default)]
    pub screen: Option<String>,
    /// Where it goes back to when it is not full screen or maximized.
    pub rect: Rect,
    #[serde(default)]
    pub maximized: bool,
    #[serde(default)]
    pub fullscreen: bool,
}

impl WindowPlace {
    /// The place with the index of its screen, the first of `screens` being the main one. `None` when nothing usable
    /// was kept, or when its screen is gone or does not show that place any more.
    pub fn load(data_dir: &Path, screens: &[Screen], smallest: (f32, f32)) -> Option<(Self, usize)> {
        let place: Self = serde_json::from_slice(&std::fs::read(data_dir.join(FILE)).ok()?).ok()?;
        let Rect { x, y, width, height } = place.rect;
        if ![x, y, width, height].iter().all(|n| n.is_finite()) || width < smallest.0 || height < smallest.1 {
            return None;
        }
        let index = match &place.screen {
            Some(id) => screens.iter().position(|screen| screen.id.as_ref() == Some(id))?,
            None => 0,
        };
        let s = screens.get(index)?.rect;
        ((x + width).min(s.x + s.width) - x.max(s.x) >= VISIBLE_WIDTH
            // The title bar is at the top.
            && y >= s.y - 1.
            && s.y + s.height - y >= VISIBLE_HEIGHT)
            .then_some((place, index))
    }

    fn save(&self, data_dir: &Path) -> std::io::Result<()> {
        let next = data_dir.join(format!("{FILE}.tmp"));
        std::fs::write(&next, serde_json::to_vec(self)?)?;
        std::fs::rename(next, data_dir.join(FILE))
    }
}

/// Takes every place the window goes to, and writes the last one.
#[derive(Clone)]
pub struct Keeper {
    data_dir: PathBuf,
    /// Not written yet.
    last: Arc<Mutex<Option<WindowPlace>>>,
    moved: Sender<()>,
}

impl Keeper {
    pub fn start(data_dir: PathBuf) -> Self {
        let (moved, moves) = channel();
        let keeper = Self { data_dir, last: Arc::default(), moved };
        let (data_dir, last) = (keeper.data_dir.clone(), Arc::clone(&keeper.last));
        std::thread::spawn(move || keep(&data_dir, &last, &moves));
        keeper
    }

    pub fn moved(&self, place: WindowPlace) {
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = Some(place);
        let _ = self.moved.send(());
    }

    /// The app ends, and its threads with it.
    pub fn write(&self) {
        write(&self.data_dir, &self.last);
    }
}

fn write(data_dir: &Path, last: &Mutex<Option<WindowPlace>>) {
    let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(place) = last.take() {
        // Without the file the window opens at its usual place.
        let _ = place.save(data_dir);
    }
}

fn keep(data_dir: &Path, last: &Mutex<Option<WindowPlace>>, moves: &Receiver<()>) {
    while moves.recv().is_ok() {
        while moves.recv_timeout(REST).is_ok() {}
        write(data_dir, last);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SMALLEST: (f32, f32) = (960., 600.);
    const MAIN: Rect = Rect { x: 0., y: 25., width: 1512., height: 900. };
    const SECOND: Rect = Rect { x: 0., y: 0., width: 1920., height: 1080. };

    fn screens() -> Vec<Screen> {
        [("main", MAIN), ("second", SECOND)].map(|(id, rect)| Screen { id: Some(id.into()), rect }).into()
    }

    fn place(screen: Option<&str>, x: f32, y: f32, width: f32, height: f32) -> WindowPlace {
        WindowPlace { screen: screen.map(Into::into), rect: Rect { x, y, width, height }, maximized: false, fullscreen: false }
    }

    #[test]
    fn the_last_place_is_kept_also_when_the_app_ends_right_after() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(WindowPlace::load(dir.path(), &screens(), SMALLEST), None);
        let keeper = Keeper::start(dir.path().to_owned());
        let last = WindowPlace { maximized: true, ..place(Some("main"), 40., 60., 1200., 800.) };
        for step in [place(Some("main"), 10., 30., 1200., 800.), last.clone()] {
            keeper.moved(step);
        }
        keeper.write();
        assert_eq!(WindowPlace::load(dir.path(), &screens(), SMALLEST), Some((last, 0)));

        let rested = place(Some("main"), 80., 90., 1200., 800.);
        keeper.moved(rested.clone());
        std::thread::sleep(REST * 4);
        assert_eq!(WindowPlace::load(dir.path(), &screens(), SMALLEST), Some((rested, 0)));
    }

    #[test]
    fn a_place_belongs_to_its_screen() {
        let dir = tempfile::tempdir().unwrap();
        let opens = |at: WindowPlace, screens: &[Screen]| {
            at.save(dir.path()).unwrap();
            WindowPlace::load(dir.path(), screens, SMALLEST).map(|(_, index)| index)
        };
        // Only the second one is that wide.
        assert_eq!(opens(place(Some("second"), 1600., 0., 1200., 800.), &screens()), Some(1));
        assert_eq!(opens(place(Some("main"), 1600., 30., 1200., 800.), &screens()), None);
        assert_eq!(opens(place(Some("second"), 100., 100., 1200., 800.), &screens()[..1]), None);
        // As earlier versions wrote it.
        assert_eq!(opens(place(None, 100., 100., 1200., 800.), &screens()), Some(0));
        for hidden in [place(None, 0., -400., 1200., 800.), place(None, 0., 900., 1200., 800.), place(None, 0., 30., 100., 100.)] {
            assert_eq!(opens(hidden, &screens()), None);
        }
        std::fs::write(dir.path().join(FILE), "{").unwrap();
        assert_eq!(WindowPlace::load(dir.path(), &screens(), SMALLEST), None);
    }
}
