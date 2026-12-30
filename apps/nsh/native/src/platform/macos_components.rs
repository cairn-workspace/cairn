use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    time::{Duration, Instant},
};

use nsh_core::JsonValue;
use nsh_platform_macos::{
    ComponentContext, Components, NativeComponent,
    objc2::{
        DefinedClass, MainThreadMarker, MainThreadOnly, Message, class, define_class,
        msg_send, rc::{Allocated, Retained},
        runtime::{AnyObject, NSObjectProtocol},
        sel,
    },
};
use objc2_app_kit::{
    NSBackingStoreType, NSBorderType, NSBox, NSBoxType, NSColor, NSControl, NSControlSize,
    NSControlStateValueOff, NSControlStateValueOn,
    NSApplication, NSDatePicker, NSFont, NSImage, NSImageView, NSPopover, NSPopoverBehavior, NSTextField,
    NSViewController, NSDatePickerElementFlags, NSDatePickerStyle, NSProgressIndicator,
    NSProgressIndicatorStyle, NSResponder, NSScrollView, NSScroller, NSScrollerStyle, NSSwitch,
    NSView, NSViewBoundsDidChangeNotification, NSWindow,
    NSWindowAnimationBehavior, NSWindowButton,
    NSWindowOrderingMode, NSWindowStyleMask, NSWindowTitleVisibility,
};
use objc2_foundation::{
    NSDate, NSEdgeInsets, NSLocale, NSNotificationCenter, NSObject, NSPoint, NSRect, NSRectEdge, NSSize,
    NSString,
    ns_string,
};
use serde_json::json;

struct ActionIvars {
    run: RefCell<Box<dyn Fn()>>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "CairnAction"]
    #[ivars = ActionIvars]
    struct Action;

    unsafe impl NSObjectProtocol for Action {}

    impl Action {
        #[unsafe(method(run:))]
        fn run(&self, _sender: Option<&AnyObject>) {
            (self.ivars().run.borrow())();
        }
    }
);

impl Action {
    fn new(mtm: MainThreadMarker, run: impl Fn() + 'static) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(ActionIvars { run: RefCell::new(Box::new(run)) });
        unsafe { msg_send![super(this), init] }
    }

    fn attach(&self, control: &NSControl) {
        unsafe {
            control.setTarget(Some(self));
            control.setAction(Some(sel!(run:)));
        }
    }
}

fn main_thread() -> MainThreadMarker {
    MainThreadMarker::new().expect("native controls are made on the main thread")
}

fn report_size(control: &NSView, context: &ComponentContext) {
    let size = control.fittingSize();
    context.set_size(size.width as f32, size.height as f32);
}

fn flag(value: Option<&JsonValue>) -> bool {
    value.and_then(JsonValue::as_bool).unwrap_or(false)
}

fn number(value: Option<&JsonValue>) -> f64 {
    value.and_then(JsonValue::as_f64).unwrap_or(0.0)
}

struct Toggle {
    control: Retained<NSSwitch>,
    _action: Retained<Action>,
}

impl Toggle {
    fn new(context: ComponentContext) -> Self {
        let mtm = main_thread();
        let control = NSSwitch::new(mtm);
        control.setControlSize(NSControlSize::Mini);
        report_size(&control, &context);
        let action = {
            let source = control.clone();
            Action::new(mtm, move || {
                context.emit("change", json!({ "checked": source.state() == NSControlStateValueOn }));
            })
        };
        action.attach(&control);
        Toggle { control, _action: action }
    }
}

impl NativeComponent for Toggle {
    fn view(&self) -> Retained<NSView> {
        Retained::into_super(Retained::into_super(self.control.clone()))
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        match name {
            "checked" => self.control.setState(if flag(value) { NSControlStateValueOn } else { NSControlStateValueOff }),
            "disabled" => self.control.setEnabled(!flag(value)),
            _ => {}
        }
    }
}

struct Spinner(Retained<NSProgressIndicator>);

impl NativeComponent for Spinner {
    fn view(&self) -> Retained<NSView> {
        Retained::into_super(self.0.clone())
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        if name == "size" {
            self.0.setControlSize(if number(value) >= 24.0 { NSControlSize::Regular } else { NSControlSize::Small });
        }
    }
}

fn spinner() -> Spinner {
    let control = NSProgressIndicator::new(main_thread());
    control.setStyle(NSProgressIndicatorStyle::Spinning);
    control.setIndeterminate(true);
    control.setControlSize(NSControlSize::Small);
    unsafe { control.startAnimation(None) };
    Spinner(control)
}

struct DateField {
    control: Retained<NSDatePicker>,
    context: ComponentContext,
    _action: Retained<Action>,
}

impl DateField {
    fn new(context: ComponentContext) -> Self {
        let mtm = main_thread();
        let control = NSDatePicker::new(mtm);
        control.setDatePickerStyle(NSDatePickerStyle::TextField);
        control.setControlSize(NSControlSize::Large);
        control.setBezeled(false);
        control.setBordered(false);
        control.setDrawsBackground(false);
        control.setLocale(Some(&NSLocale::localeWithLocaleIdentifier(ns_string!("zh_Hans_CN"))));
        let action = {
            let (source, context) = (control.clone(), context.clone());
            Action::new(mtm, move || {
                let ms = source.dateValue().timeIntervalSince1970() * 1000.0;
                context.emit("change", json!({ "value": ms.round() }));
            })
        };
        action.attach(&control);
        DateField { control, context, _action: action }
    }
}

impl NativeComponent for DateField {
    fn view(&self) -> Retained<NSView> {
        Retained::into_super(Retained::into_super(self.control.clone()))
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        match name {
            "value" => {
                let date = NSDate::dateWithTimeIntervalSince1970(number(value) / 1000.0);
                self.control.setDateValue(&date);
            }
            "withDate" => {
                let mut parts = NSDatePickerElementFlags::HourMinute;
                if flag(value) {
                    parts |= NSDatePickerElementFlags::YearMonthDay;
                }
                self.control.setDatePickerElements(parts);
                self.control.setPresentsCalendarOverlay(flag(value));
                report_size(&self.control, &self.context);
            }
            _ => {}
        }
    }
}

const SCROLLER_LINGER: Duration = Duration::from_millis(1200);

struct ScrollBarIvars {
    shown: Cell<Option<Instant>>,
}

define_class!(
    #[unsafe(super(NSScrollView, NSView, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "CairnScrollBar"]
    #[ivars = ScrollBarIvars]
    struct ScrollBarView;

    unsafe impl NSObjectProtocol for ScrollBarView {}

    impl ScrollBarView {
        #[unsafe(method_id(hitTest:))]
        fn hit_test(&self, point: NSPoint) -> Option<Retained<NSView>> {
            let hit: Option<Retained<NSView>> = unsafe { msg_send![super(self), hitTest: point] };
            let shown = &self.ivars().shown;
            let live = shown.get().is_some_and(|at| at.elapsed() < SCROLLER_LINGER);
            let hit = hit.filter(|view| live && view.downcast_ref::<NSScroller>().is_some());
            if hit.is_some() {
                shown.set(Some(Instant::now()));
            }
            hit
        }
    }
);

define_class!(
    #[unsafe(super(NSView, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "CairnScrollExtent"]
    struct Extent;

    unsafe impl NSObjectProtocol for Extent {}

    impl Extent {
        #[unsafe(method(isFlipped))]
        fn is_flipped(&self) -> bool {
            true
        }
    }
);

struct ScrollBar {
    bar: Retained<ScrollBarView>,
    extent: Retained<Extent>,
    following: Rc<Cell<bool>>,
    last_clip_y: Rc<Cell<f64>>,
    last_clip_size: Rc<Cell<(f64, f64)>>,
    offset: f64,
    moved: Retained<Action>,
}

impl ScrollBar {
    fn new(context: ComponentContext) -> Self {
        let mtm = main_thread();
        let bar: Retained<ScrollBarView> = {
            let this = ScrollBarView::alloc(mtm).set_ivars(ScrollBarIvars { shown: Cell::new(None) });
            unsafe { msg_send![super(this), init] }
        };
        bar.setBorderType(NSBorderType::NoBorder);
        bar.setDrawsBackground(false);
        bar.setHasVerticalScroller(true);
        bar.setScrollerStyle(NSScrollerStyle::Overlay);
        bar.setAutohidesScrollers(true);
        bar.setAutomaticallyAdjustsContentInsets(false);
        let extent: Retained<Extent> = unsafe { msg_send![Extent::alloc(mtm), init] };
        bar.setDocumentView(Some(&extent));
        let clip = bar.contentView();
        clip.setPostsBoundsChangedNotifications(true);
        let initial_bounds = clip.bounds();
        let following = Rc::new(Cell::new(false));
        let last_clip_y = Rc::new(Cell::new(initial_bounds.origin.y));
        let last_clip_size = Rc::new(Cell::new((initial_bounds.size.width, initial_bounds.size.height)));
        let moved = {
            let (clip, following, last_clip_y, last_clip_size) =
                (clip.clone(), following.clone(), last_clip_y.clone(), last_clip_size.clone());
            Action::new(mtm, move || {
                let bounds = clip.bounds();
                let origin_y = bounds.origin.y;
                let size = (bounds.size.width, bounds.size.height);
                if following.get() {
                    last_clip_y.set(origin_y);
                    last_clip_size.set(size);
                    return;
                }
                let prev_size = last_clip_size.get();
                if (size.0 - prev_size.0).abs() >= 0.5 || (size.1 - prev_size.1).abs() >= 0.5 {
                    last_clip_size.set(size);
                    last_clip_y.set(origin_y);
                    return;
                }
                let prev_y = last_clip_y.get();
                if (origin_y - prev_y).abs() < 0.5 {
                    return;
                }
                last_clip_y.set(origin_y);
                context.emit("drag", json!({ "offset": origin_y }));
            })
        };
        unsafe {
            NSNotificationCenter::defaultCenter().addObserver_selector_name_object(
                &moved,
                sel!(run:),
                Some(NSViewBoundsDidChangeNotification),
                Some(&clip),
            );
        }
        ScrollBar { bar, extent, following, last_clip_y, last_clip_size, offset: 0.0, moved }
    }

    fn sync_clip_snapshot(&self) {
        let bounds = self.bar.contentView().bounds();
        self.last_clip_y.set(bounds.origin.y);
        self.last_clip_size.set((bounds.size.width, bounds.size.height));
    }

    fn follow(&self, flash: bool) {
        let clip = self.bar.contentView();
        if (clip.bounds().origin.y - self.offset).abs() < 0.5 {
            self.sync_clip_snapshot();
            return;
        }
        self.following.set(true);
        clip.scrollToPoint(NSPoint::new(0.0, self.offset));
        self.bar.reflectScrolledClipView(&clip);
        self.sync_clip_snapshot();
        if flash {
            self.bar.flashScrollers();
            self.bar.ivars().shown.set(Some(Instant::now()));
        }
        self.following.set(false);
    }
}

impl Drop for ScrollBar {
    fn drop(&mut self) {
        unsafe { NSNotificationCenter::defaultCenter().removeObserver(&self.moved) };
    }
}

impl NativeComponent for ScrollBar {
    fn view(&self) -> Retained<NSView> {
        Retained::into_super(Retained::into_super(self.bar.clone()))
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        match name {
            "extent" => {
                self.following.set(true);
                self.extent.setFrame(NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(1.0, number(value))));
                self.sync_clip_snapshot();
                self.following.set(false);
                self.follow(false);
            }
            "inset" => {
                self.following.set(true);
                self.bar.setScrollerInsets(NSEdgeInsets { top: number(value), left: 0.0, bottom: 0.0, right: 0.0 });
                self.sync_clip_snapshot();
                self.following.set(false);
            }
            "offset" => {
                let next = number(value);
                let changed = (next - self.offset).abs() >= 0.5;
                self.offset = next;
                if changed {
                    self.follow(true);
                }
            }
            _ => {}
        }
    }
}

struct SheetIvars {
    ready: Cell<bool>,
    parent: RefCell<Option<Retained<NSWindow>>>,
}

define_class!(
    #[unsafe(super(NSView, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "CairnSheetAnchor"]
    #[ivars = SheetIvars]
    struct SheetAnchor;

    unsafe impl NSObjectProtocol for SheetAnchor {}

    impl SheetAnchor {
        #[unsafe(method(viewWillMoveToWindow:))]
        fn leaving(&self, next: Option<&NSWindow>) {
            if next.is_none()
                && let Some(sheet) = self.window()
                && let Some(parent) = self.ivars().parent.borrow_mut().take()
            {
                if !sheet.isVisible() {
                    return;
                }
                fade_away(&outermost(self), &sheet, &parent);
            }
        }

        #[unsafe(method(viewDidMoveToWindow))]
        fn moved(&self) {
            if let Some(window) = self.window().filter(|window| !window.isVisible()) {
                window.setAlphaValue(0.0);
            }
            self.present_soon();
        }

        #[unsafe(method(present))]
        fn present(&self) {
            let Some(window) = self.window() else { return };
            if !self.ivars().ready.get() || self.ivars().parent.borrow().is_some() {
                return;
            }
            let Some(parent) = window.parentWindow() else {
                window.setAlphaValue(1.0);
                return;
            };
            parent.removeChildWindow(&window);
            window.orderOut(None);
            window.setAlphaValue(1.0);
            parent.beginSheet_completionHandler(&window, None);
            *self.ivars().parent.borrow_mut() = Some(parent);
        }
    }
);

impl SheetAnchor {
    fn present_soon(&self) {
        unsafe {
            let _: () = msg_send![self, performSelector: sel!(present), withObject: None::<&AnyObject>, afterDelay: 0.0f64];
        }
    }
}

struct Sheet(Retained<SheetAnchor>);

impl Sheet {
    fn new() -> Self {
        let this = SheetAnchor::alloc(main_thread()).set_ivars(SheetIvars { ready: Cell::new(false), parent: RefCell::new(None) });
        Sheet(unsafe { msg_send![super(this), init] })
    }
}

impl NativeComponent for Sheet {
    fn view(&self) -> Retained<NSView> {
        Retained::into_super(self.0.clone())
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        if name == "ready" && value.and_then(JsonValue::as_bool) == Some(true) {
            self.0.ivars().ready.set(true);
            self.0.present_soon();
        }
    }
}

const SHEET_LEAVES_S: f64 = 0.2;
const SHEET_SHADE: f64 = 0.17;
const PARENT_CORNER: f64 = 18.0;

fn picture_of(view: &NSView) -> Option<Retained<NSView>> {
    let bounds = view.bounds();
    unsafe {
        let pixels: Option<Retained<AnyObject>> = msg_send![view, bitmapImageRepForCachingDisplayInRect: bounds];
        let pixels = pixels?;
        let _: () = msg_send![view, cacheDisplayInRect: bounds, toBitmapImageRep: &*pixels];
        let blank: Allocated<AnyObject> = msg_send![class!(NSImage), alloc];
        let image: Retained<AnyObject> = msg_send![blank, initWithSize: bounds.size];
        let _: () = msg_send![&image, addRepresentation: &*pixels];
        msg_send![class!(NSImageView), imageViewWithImage: &*image]
    }
}

fn outermost(view: &NSView) -> Retained<NSView> {
    let mut top = view.retain();
    while let Some(above) = unsafe { top.superview() } {
        top = above;
    }
    top
}

fn stand_in(frame: NSRect, style: NSWindowStyleMask, content: &NSView) -> Retained<NSWindow> {
    let window = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(main_thread()),
            frame,
            style,
            NSBackingStoreType::Buffered,
            false,
        )
    };
    unsafe { window.setReleasedWhenClosed(false) };
    window.setTitlebarAppearsTransparent(true);
    window.setTitleVisibility(NSWindowTitleVisibility::Hidden);
    window.setIgnoresMouseEvents(true);
    window.setAnimationBehavior(NSWindowAnimationBehavior::None);
    window.setContentView(Some(content));
    window.setFrame_display(frame, true);
    window
}

fn shade_over(parent: &NSWindow) -> Retained<NSWindow> {
    let shade = NSBox::new(main_thread());
    shade.setBoxType(NSBoxType::Custom);
    shade.setBorderWidth(0.0);
    shade.setCornerRadius(PARENT_CORNER);
    shade.setFillColor(&NSColor::colorWithWhite_alpha(0.0, SHEET_SHADE));
    let window = stand_in(parent.frame(), NSWindowStyleMask::Borderless, &shade);
    window.setOpaque(false);
    window.setHasShadow(false);
    window.setBackgroundColor(Some(&NSColor::clearColor()));
    window
}

fn fade_away(content: &NSView, sheet: &NSWindow, parent: &NSWindow) {
    let Some(picture) = picture_of(content) else { return };
    let leaving = stand_in(sheet.frame(), sheet.styleMask(), &picture);
    leaving.setOpaque(sheet.isOpaque());
    leaving.setBackgroundColor(Some(&sheet.backgroundColor()));
    for window in [shade_over(parent), leaving] {
        unsafe {
            parent.addChildWindow_ordered(&window, NSWindowOrderingMode::Above);
            for kind in [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton] {
                if let Some(button) = window.standardWindowButton(kind) {
                    button.setAlphaValue(0.0);
                }
            }
            let animator: Retained<AnyObject> = msg_send![&window, animator];
            let fade: Retained<Leaving> = Leaving::new(window, animator);
            let _: () = msg_send![&fade, performSelector: sel!(start), withObject: None::<&AnyObject>, afterDelay: 0.0f64];
        }
    }
}

struct LeavingIvars {
    window: Retained<NSWindow>,
    animator: Retained<AnyObject>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "CairnLeavingWindow"]
    #[ivars = LeavingIvars]
    struct Leaving;

    impl Leaving {
        #[unsafe(method(start))]
        fn start(&self) {
            let context = class!(NSAnimationContext);
            unsafe {
                let _: () = msg_send![context, beginGrouping];
                let current: Retained<AnyObject> = msg_send![context, currentContext];
                let _: () = msg_send![&current, setDuration: SHEET_LEAVES_S];
                let _: () = msg_send![&self.ivars().animator, setAlphaValue: 0.0f64];
                let _: () = msg_send![context, endGrouping];
                let _: () = msg_send![&self.ivars().window, performSelector: sel!(close), withObject: None::<&AnyObject>, afterDelay: SHEET_LEAVES_S];
            }
        }
    }
);

impl Leaving {
    fn new(window: Retained<NSWindow>, animator: Retained<AnyObject>) -> Retained<Self> {
        let this = Self::alloc(main_thread()).set_ivars(LeavingIvars { window, animator });
        unsafe { msg_send![super(this), init] }
    }
}

pub fn register(components: &Components) {
    components.register("cairn.switch", Rc::new(|context| Box::new(Toggle::new(context)) as Box<dyn NativeComponent>));
    components.register("cairn.spinner", Rc::new(|_| Box::new(spinner()) as Box<dyn NativeComponent>));
    components.register("cairn.date", Rc::new(|context| Box::new(DateField::new(context)) as Box<dyn NativeComponent>));
    components.register("cairn.scrollbar", Rc::new(|context| Box::new(ScrollBar::new(context)) as Box<dyn NativeComponent>));
    components.register("cairn.sheet", Rc::new(|_| Box::new(Sheet::new()) as Box<dyn NativeComponent>));
    components.register("cairn.dock-badge", Rc::new(|_| Box::new(DockBadge::new()) as Box<dyn NativeComponent>));
    components.register("cairn.arrow-popover", Rc::new(|_| Box::new(ArrowPopover::new()) as Box<dyn NativeComponent>));
}

struct DockBadge(Retained<NSView>);

impl DockBadge {
    fn new() -> Self {
        DockBadge(NSView::new(main_thread()))
    }
}

impl NativeComponent for DockBadge {
    fn view(&self) -> Retained<NSView> {
        self.0.clone()
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        if name == "label" {
            let mtm = main_thread();
            let tile = NSApplication::sharedApplication(mtm).dockTile();
            let text = value.and_then(JsonValue::as_str).unwrap_or("");
            if text.is_empty() {
                tile.setBadgeLabel(None);
            } else {
                tile.setBadgeLabel(Some(&objc2_foundation::NSString::from_str(text)));
            }
        }
    }
}

struct Outcome {
    ok: bool,
    title: String,
    detail: String,
}

impl Outcome {
    fn read(value: &JsonValue) -> Option<Self> {
        let text = |name: &str| value.get(name).and_then(JsonValue::as_str).unwrap_or("").to_string();
        value.is_object().then(|| Outcome { ok: flag(value.get("ok")), title: text("title"), detail: text("detail") })
    }
}

const POPOVER_TEXT_LEFT: f64 = 40.0;
const POPOVER_RIGHT: f64 = 16.0;
const POPOVER_EDGE: f64 = 12.0;
const POPOVER_TEXT_MAX: f64 = 280.0;
const POPOVER_MARK: f64 = 18.0;
const POPOVER_LINES: isize = 10;

unsafe extern "C" {
    fn NSAccessibilityPostNotificationWithUserInfo(element: &AnyObject, notification: &NSString, user_info: Option<&AnyObject>);
}

fn announce(near: &NSView, text: &str) {
    let Some(window) = near.window() else { return };
    let words = NSString::from_str(text);
    unsafe {
        let info: Retained<AnyObject> = msg_send![
            class!(NSDictionary),
            dictionaryWithObject: &*words,
            forKey: ns_string!("AXAnnouncementKey"),
        ];
        NSAccessibilityPostNotificationWithUserInfo(&window, ns_string!("AXAnnouncementRequested"), Some(&info));
    }
}

fn popover_text(text: &str, font: &NSFont, color: &NSColor) -> (Retained<NSTextField>, NSSize) {
    let label = NSTextField::wrappingLabelWithString(&NSString::from_str(text), main_thread());
    label.setFont(Some(font));
    label.setTextColor(Some(color));
    label.setMaximumNumberOfLines(POPOVER_LINES);
    let size = label.sizeThatFits(NSSize::new(POPOVER_TEXT_MAX, f64::MAX));
    (label, NSSize::new(size.width.min(POPOVER_TEXT_MAX).ceil(), size.height.ceil()))
}

fn outcome_view(outcome: &Outcome) -> Retained<NSView> {
    let mtm = main_thread();
    let (title, title_size) = popover_text(&outcome.title, &NSFont::systemFontOfSize_weight(13.0, 0.23), &NSColor::labelColor());
    let (detail, detail_size) = popover_text(&outcome.detail, &NSFont::systemFontOfSize(12.0), &NSColor::secondaryLabelColor());
    let text_width = title_size.width.max(detail_size.width);
    let gap = if outcome.detail.is_empty() { 0.0 } else { 2.0 };
    let detail_height = if outcome.detail.is_empty() { 0.0 } else { detail_size.height };
    let size = NSSize::new(POPOVER_TEXT_LEFT + text_width + POPOVER_RIGHT, POPOVER_EDGE * 2.0 + title_size.height + gap + detail_height);
    let content = NSView::initWithFrame(NSView::alloc(mtm), NSRect::new(NSPoint::new(0.0, 0.0), size));
    let title_bottom = size.height - POPOVER_EDGE - title_size.height;
    title.setFrame(NSRect::new(NSPoint::new(POPOVER_TEXT_LEFT, title_bottom), NSSize::new(text_width, title_size.height)));
    content.addSubview(&title);
    if !outcome.detail.is_empty() {
        detail.setFrame(NSRect::new(NSPoint::new(POPOVER_TEXT_LEFT, POPOVER_EDGE), NSSize::new(text_width, detail_height)));
        content.addSubview(&detail);
    }
    let (symbol, tint) = if outcome.ok {
        (ns_string!("checkmark.circle.fill"), NSColor::systemGreenColor())
    } else {
        (ns_string!("exclamationmark.triangle.fill"), NSColor::systemOrangeColor())
    };
    if let Some(image) = NSImage::imageWithSystemSymbolName_accessibilityDescription(symbol, None) {
        let mark = NSImageView::imageViewWithImage(&image, mtm);
        let middle = title_bottom + title_size.height / 2.0;
        mark.setFrame(NSRect::new(NSPoint::new(14.0, middle - POPOVER_MARK / 2.0), NSSize::new(POPOVER_MARK, POPOVER_MARK)));
        mark.setContentTintColor(Some(&tint));
        content.addSubview(&mark);
    }
    content
}

struct ArrowPopover {
    anchor: Retained<NSView>,
    popover: Option<Retained<NSPopover>>,
}

impl ArrowPopover {
    fn new() -> Self {
        ArrowPopover { anchor: NSView::new(main_thread()), popover: None }
    }

    fn close(&mut self) {
        if let Some(popover) = self.popover.take() {
            popover.close();
        }
    }

    fn show(&mut self, outcome: &Outcome) {
        self.close();
        if self.anchor.window().is_none() {
            return;
        }
        let mtm = main_thread();
        let content = outcome_view(outcome);
        let controller = NSViewController::new(mtm);
        controller.setView(&content);
        let popover = NSPopover::new(mtm);
        popover.setBehavior(NSPopoverBehavior::Transient);
        popover.setContentSize(content.frame().size);
        popover.setContentViewController(Some(&controller));
        popover.showRelativeToRect_ofView_preferredEdge(self.anchor.bounds(), &self.anchor, NSRectEdge::MaxX);
        announce(&self.anchor, &format!("{}\n{}", outcome.title, outcome.detail));
        self.popover = Some(popover);
    }
}

impl Drop for ArrowPopover {
    fn drop(&mut self) {
        self.close();
    }
}

impl NativeComponent for ArrowPopover {
    fn view(&self) -> Retained<NSView> {
        self.anchor.clone()
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        if name != "result" {
            return;
        }
        match value.and_then(Outcome::read) {
            Some(outcome) => self.show(&outcome),
            None => self.close(),
        }
    }
}
