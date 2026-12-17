// Runs the real omnibar overlay's show and resign-key paths and checks that
// typed keys stay with the omnibar: the text field's editor is the panel's
// first responder after show, and focus is reclaimed when it drifts back to
// the browser window. No window is ever ordered on screen: the panel's
// ordering methods are replaced before the overlay exists, and the two
// application facts windowDidResignKey reads (is the app active, which window
// is key) come from this process's NSApplication subclass, not the window
// server.
#import "../src/omnibar_overlay_bridge.mm"

#import <objc/runtime.h>
#include <cstdio>
#include <cstdlib>

static BOOL gAppActive = YES;
static NSWindow* gKeyWindow = nil;
static NSUInteger gMakeKeyCalls = 0;
static int failures = 0;

@interface OmnibarFocusTestApplication : NSApplication
@end
@implementation OmnibarFocusTestApplication
- (BOOL)isActive { return gAppActive; }
- (NSWindow*)keyWindow { return gKeyWindow; }
@end

// The browser window the overlay is anchored to. It never appears.
@interface OmnibarFocusParentWindow : NSWindow
@end
@implementation OmnibarFocusParentWindow
- (void)addChildWindow:(NSWindow*)child ordered:(NSWindowOrderingMode)place {}
@end

static void Expect(BOOL ok, const char* message) {
  if (!ok) {
    std::fprintf(stderr, "FAIL: %s\n", message);
    ++failures;
  }
}

static void NeverShown(id self, SEL _cmd, ...) {
  std::fprintf(stderr, "FAIL: the overlay tried to show a window (%s)\n", sel_getName(_cmd));
  std::exit(1);
}
static void OrderOutOnly(id self, SEL _cmd, NSWindowOrderingMode place, NSInteger relativeTo) {
  if (place != NSWindowOut) NeverShown(self, _cmd);
}
static void RecordMakeKey(id self, SEL _cmd, id sender) { ++gMakeKeyCalls; }
static BOOL ReportVisible(id self, SEL _cmd) { return YES; }

static void ReplacePanelOrdering() {
  Class panel = BSOmnibarPanel.class;
  auto replace = [&](SEL selector, IMP implementation) {
    Method method = class_getInstanceMethod(panel, selector);
    if (!class_addMethod(panel, selector, implementation, method_getTypeEncoding(method))) {
      method_setImplementation(class_getInstanceMethod(panel, selector), implementation);
    }
  };
  replace(@selector(makeKeyAndOrderFront:), (IMP)RecordMakeKey);
  replace(@selector(orderFront:), (IMP)NeverShown);
  replace(@selector(orderFrontRegardless), (IMP)NeverShown);
  replace(@selector(orderWindow:relativeTo:), (IMP)OrderOutOnly); // dismiss orders out
  // windowDidResignKey reclaims focus only while the panel is on screen.
  replace(@selector(isVisible), (IMP)ReportVisible);
}

static void DrainMainQueue() {
  for (int i = 0; i < 5; ++i) CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.01, false);
}

static BOOL TextFieldHasFocus(BSOmnibarOverlay* overlay) {
  NSText* editor = overlay.textField.currentEditor;
  return editor != nil && overlay.panel.firstResponder == editor;
}

static void ResignKey(BSOmnibarOverlay* overlay) {
  [overlay windowDidResignKey:[NSNotification notificationWithName:NSWindowDidResignKeyNotification
                                                            object:overlay.panel]];
  DrainMainQueue();
}

int main() {
  @autoreleasepool {
    [OmnibarFocusTestApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    ReplacePanelOrdering();

    OmnibarFocusParentWindow* parent = [[OmnibarFocusParentWindow alloc]
        initWithContentRect:NSMakeRect(0, 0, 1200, 800)
                  styleMask:NSWindowStyleMaskBorderless
                    backing:NSBackingStoreBuffered
                      defer:NO];
    parent.releasedWhenClosed = NO;
    NSWindow* otherPanel = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 200, 100)
                                                       styleMask:NSWindowStyleMaskBorderless
                                                         backing:NSBackingStoreBuffered
                                                           defer:NO];
    otherPanel.releasedWhenClosed = NO;

    __block NSString* resolvedAction = nil;
    BSOmnibarOverlay* overlay = [[BSOmnibarOverlay alloc]
        initWithPromptId:@"focus-test"
              sourceView:parent.contentView
                 payload:@{@"initialValue" : @"example.com"}
                 resolve:^(NSString* action, NSString*, NSDictionary*, NSInteger) { resolvedAction = action; }
            inputChanged:^(NSString*, BOOL, BOOL, NSDictionary*, NSInteger) {}
        selectionChanged:^(NSDictionary*, NSInteger, NSString*) {}
        deleteSuggestion:^(NSDictionary*, NSInteger, NSString*) {}];

    gKeyWindow = overlay.panel;
    // AppKit may already have made the field first responder when the panel
    // got its content; start from no focus so show has to claim it.
    [overlay.panel makeFirstResponder:overlay.panel];
    Expect(!TextFieldHasFocus(overlay), "setup: nothing is focused before show");
    [overlay show];
    Expect(gMakeKeyCalls > 0, "show asks for the panel to become key");
    Expect(TextFieldHasFocus(overlay), "after show, the text field's editor is the panel's first responder");
    DrainMainQueue();
    Expect(TextFieldHasFocus(overlay), "the deferred re-focus after show keeps the text field focused");

    // Focus drifted back to the browser window while the overlay is open.
    [overlay.panel makeFirstResponder:overlay.panel];
    Expect(!TextFieldHasFocus(overlay), "setup: the text field lost focus");
    gKeyWindow = parent;
    ResignKey(overlay);
    Expect(TextFieldHasFocus(overlay), "after the panel resigns key to its browser window, the text field is refocused");
    Expect(resolvedAction == nil, "refocusing does not dismiss the overlay");

    // Another native panel took key on purpose: leave it alone.
    [overlay.panel makeFirstResponder:overlay.panel];
    gKeyWindow = otherPanel;
    ResignKey(overlay);
    Expect(!TextFieldHasFocus(overlay), "focus is not reclaimed from another key panel");
    Expect(resolvedAction == nil, "another key panel does not dismiss the overlay");

    // The app itself was deactivated: dismiss instead of fighting for focus.
    gAppActive = NO;
    ResignKey(overlay);
    Expect([resolvedAction isEqualToString:@"dismiss"], "resigning key while the app is inactive dismisses");

    [otherPanel close];
    [parent close];
    if (failures) return 1;
    std::printf("omnibar focus checks passed; no window was shown\n");
  }
  return 0;
}
