// Work in logical points on the lights' monitor. Only offsets within the
// transparent reminder window are returned to its WebView.
use super::{PanelSide, ISLAND_SIGNAL_HEIGHT, ISLAND_SIGNAL_WIDTH};

pub const WIDTH: f64 = 520.0;
pub const HEIGHT: f64 = 416.0;

#[derive(Clone, Copy, Debug)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Layout {
    pub x: f64,
    pub y: f64,
    pub side: i8,
    pub expanded: bool,
    pub visible: bool,
    pub previous: Option<(f64, f64)>,
}

pub fn arrange(
    screen: (f64, f64),
    signal: (f64, f64),
    visible: bool,
    panel: Option<PanelSide>,
    previous: Option<Rect>,
) -> (Rect, Layout) {
    let (w, h) = screen;
    let cx = signal.0 + ISLAND_SIGNAL_WIDTH / 2.0;
    let top = signal.1;
    let visible = visible && (0.0..=w).contains(&cx) && (-8.0..h).contains(&top);
    let (cx, top) = if visible { (cx, top) } else { (w / 2.0, 0.0) };
    // Prefer the side opposite the panel, except at the very edge.
    let left = match panel {
        Some(PanelSide::Right) => cx >= 210.0,
        Some(PanelSide::Left) => w - cx < 210.0,
        None => cx >= w / 2.0,
    };
    let side = if left { -1 } else { 1 };
    let below = h - top >= 314.0;
    let x = cx - if left { WIDTH - 80.0 } else { 80.0 };
    let y = top - if below { 88.0 } else { HEIGHT - ISLAND_SIGNAL_HEIGHT };
    let mut stage = Rect {
        x: x.clamp(0.0, (w - WIDTH).max(0.0)),
        y: y.clamp(0.0, (h - HEIGHT).max(0.0)),
        width: WIDTH,
        height: HEIGHT,
    };
    // During the short, click-through return only, span the journey from the
    // dragged bird or the player back to the lights, even if the lights moved.
    let previous = previous.filter(|p| {
        p.x < w && p.y < h && p.x + p.width > 0.0 && p.y + p.height > 0.0
    }).map(|p| {
        let right = (stage.x + stage.width).max((p.x + p.width).min(w));
        let bottom = (stage.y + stage.height).max((p.y + p.height).min(h));
        stage.x = stage.x.min(p.x.max(0.0));
        stage.y = stage.y.min(p.y.max(0.0));
        stage.width = right - stage.x;
        stage.height = bottom - stage.y;
        (p.x - stage.x, p.y - stage.y)
    });
    (stage, Layout {
        x: cx - stage.x,
        y: top - stage.y,
        side,
        expanded: panel.is_some(),
        visible,
        previous,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bird_can_leave_either_side_at_the_top_and_bottom_of_the_screen() {
        for (x, y, panel, side) in [
            (645., 0., None, -1),
            (0., 0., Some(PanelSide::Right), 1),
            (1290., 830., Some(PanelSide::Left), -1),
            (420., 375., Some(PanelSide::Left), 1),
            (420., 375., Some(PanelSide::Right), -1),
        ] {
            let (s, home) = arrange((1440., 900.), (x, y), true, panel, None);
            assert_eq!(home.side, side);
            assert_eq!((home.x + s.x, home.y + s.y), (x + 75., y));
            assert!(s.x >= 0. && s.y >= 0. && s.x + s.width <= 1440. && s.y + s.height <= 900.);
        }
    }

    #[test]
    fn return_spans_both_positions_without_moving_the_lights() {
        let old = Rect { x: 30., y: 420., width: WIDTH, height: HEIGHT };
        let (s, home) = arrange((1440., 900.), (1140., 60.), true, None, Some(old));
        assert_eq!(home.previous, Some((0., 420.)));
        assert_eq!((s.x + home.x, s.y + home.y), (1215., 60.));
        assert_eq!(s.height, 836.);
        let (_, hidden) = arrange((1440., 900.), (-2400., 0.), true, None, Some(old));
        assert!(!hidden.visible);
    }
}
