// Runs the real capture entry against windows that must be refused. No window
// is ever ordered on screen and nothing is captured, so this needs neither a
// display session nor Screen Recording permission.
#import "../src/window_capture_bridge.mm"

#include <cstdio>
#include <cstdlib>
#include <string>

// Minimizing a real window needs it on screen, so this one only reports it.
@interface MinimizedReportingWindow : NSWindow
@end
@implementation MinimizedReportingWindow
- (BOOL)isMiniaturized { return YES; }
@end

static int failures = 0;

static void ExpectRefusal(NSWindow* window, const char* expected, const char* label) {
  __block bool called = false;
  __block std::string error;
  __block size_t bytes = 0;
  CaptureWindow(window, 0, ^(CaptureResult* result) {
    called = true;
    error = result->error;
    bytes = result->png.size();
    delete result;
  });
  // A refusal answers synchronously; a capture attempt would answer later
  // from ScreenCaptureKit or the main queue.
  if (!called || bytes != 0 || error.find(expected) == std::string::npos) {
    std::fprintf(stderr, "FAIL %s: called=%d bytes=%zu error=\"%s\" expected \"%s\"\n",
                 label, called, bytes, error.c_str(), expected);
    ++failures;
  }
}

int main() {
  @autoreleasepool {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    const NSRect frame = NSMakeRect(0, 0, 400, 300);
    NSWindow* hidden = [[NSWindow alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskBorderless
                                                     backing:NSBackingStoreBuffered defer:NO];
    NSWindow* minimized = [[MinimizedReportingWindow alloc] initWithContentRect:frame
        styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
    hidden.releasedWhenClosed = NO;
    minimized.releasedWhenClosed = NO;

    ExpectRefusal(nil, "does not belong to a window", "no window");
    // Real AppKit state: a window that was never ordered front is not visible.
    if (hidden.visible || hidden.windowNumber <= 0) {
      std::fprintf(stderr, "FAIL setup: hidden window visible=%d number=%ld\n", hidden.visible, (long)hidden.windowNumber);
      return 1;
    }
    ExpectRefusal(hidden, "not on screen", "hidden window");
    ExpectRefusal(minimized, "minimized", "minimized window");

    [hidden close];
    [minimized close];
    if (failures) return 1;
    std::printf("capture refusals passed; no window was shown\n");
  }
  return 0;
}
