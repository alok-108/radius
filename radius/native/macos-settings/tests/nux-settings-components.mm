// Synthetic, unshown AppKit tests of the actual addon translation unit.
// No showWithData, application activation, real auth, import, provider, defaults,
// appearance preference, credential service, or Electron runtime is used.
#import "../src/macos_settings_bridge.mm"
#include <stdio.h>

static NSUInteger checks, failures;
static NSMutableArray<NSDictionary*>* actions;
static NSString* pendingJSON;
static void Check(BOOL ok, NSString* message) {
  checks++;
  if (!ok) { failures++; fprintf(stderr, "FAIL: %s\n", message.UTF8String); }
}
static void Require(BOOL ok, NSString* message) {
  Check(ok, message);
  if (!ok) exit(1);
}

// Supply only the N-API calls used by the production callback emitter. The
// sentinel environment cannot address Node or any provider. Other bridge
// callbacks remain unset. This also tests real JSON action serialization.
extern "C" napi_status napi_open_handle_scope(napi_env env, napi_handle_scope* result) {
  *result = nullptr; return napi_ok;
}
extern "C" napi_status napi_close_handle_scope(napi_env env, napi_handle_scope scope) { return napi_ok; }
extern "C" napi_status napi_get_reference_value(napi_env env, napi_ref ref, napi_value* result) {
  *result = nullptr; return napi_ok;
}
extern "C" napi_status napi_get_global(napi_env env, napi_value* result) { *result = nullptr; return napi_ok; }
extern "C" napi_status napi_create_string_utf8(napi_env env, const char* text, size_t length, napi_value* result) {
  pendingJSON = [[NSString alloc] initWithBytes:text length:length == NAPI_AUTO_LENGTH ? strlen(text) : length
    encoding:NSUTF8StringEncoding];
  *result = nullptr; return napi_ok;
}
extern "C" napi_status napi_call_function(napi_env env, napi_value receiver, napi_value function,
  size_t argc, const napi_value* argv, napi_value* result) {
  Require(env == gNuxCallbackEnv && argc == 1 && pendingJSON != nil, @"Only synthetic NUX actions enter the callback sink");
  NSDictionary* payload = [NSJSONSerialization JSONObjectWithData:[pendingJSON dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
  Require([payload isKindOfClass:NSDictionary.class], @"Production NUX callbacks serialize a dictionary");
  [actions addObject:payload]; pendingJSON = nil; *result = nullptr; return napi_ok;
}

@interface NuxUnshownPanel : NSPanel
@property(nonatomic) BOOL simulateVisibleForAuthMotion;
@end
@implementation NuxUnshownPanel
- (BOOL)isVisible { return self.simulateVisibleForAuthMotion || [super isVisible]; }
- (void)orderWindow:(NSWindowOrderingMode)place relativeTo:(NSInteger)other {
  Require(place == NSWindowOut, @"The component harness must never order a window onscreen");
  [super orderWindow:place relativeTo:other];
}
- (void)makeKeyAndOrderFront:(id)sender { Require(NO, @"No test may activate its panel"); }
- (void)orderFrontRegardless { Require(NO, @"No test may show its panel"); }
@end

// Intercept only the modal-loop completion boundary. Production helper
// rendering, selection, gating and consent targets all remain real.
@interface NuxImportCompletionProbe : BrowserImportDialogHelper
@property(nonatomic) NSUInteger completions;
@end
@implementation NuxImportCompletionProbe
- (void)finishWithResponse:(NSModalResponse)response panel:(NSWindow*)panel closePanel:(BOOL)closePanel importPasswords:(BOOL)passwords {
  self.completions++; self.modalResponse = response; self.importPasswords = passwords;
}
@end

static NSArray<NSView*>* Descendants(NSView* root) {
  NSMutableArray* result = [NSMutableArray array];
  for (NSView* child in root.subviews) { [result addObject:child]; [result addObjectsFromArray:Descendants(child)]; }
  return result;
}
static NSArray<NSView*>* ViewsOfClass(NSView* root, Class klass) {
  NSMutableArray* result = [NSMutableArray array];
  for (NSView* view in Descendants(root)) if ([view isKindOfClass:klass]) [result addObject:view];
  return result;
}
// These are drawing inputs, not AX labels/help, identifiers or fixture names.
// The test window intentionally stays hidden: visibility is relative to root.
static BOOL DrawnWithinRoot(NSView* view, NSView* root) {
  if (NSIsEmptyRect(view.bounds) || !NSIntersectsRect([view convertRect:view.bounds toView:root], root.bounds)) return NO;
  for (NSView* node=view; node; node=node.superview) {
    if (node.hidden || node.alphaValue <= 0.001 || (node.layer && (node.layer.hidden || node.layer.opacity <= 0.001))) return NO;
    if (node == root) return YES;
  }
  return NO;
}
static NSString* DrawnControlText(NSView* view) {
  if ([view isKindOfClass:NSTextField.class]) return [(NSTextField*)view stringValue];
  if ([view isKindOfClass:NSTextView.class]) return [(NSTextView*)view string];
  if ([view isKindOfClass:NSButton.class] && [(NSButton*)view imagePosition] != NSImageOnly) return [(NSButton*)view title];
  return @"";
}
static BOOL ContainsVisiblePlaceholder(NSString* text) {
  NSRegularExpression* expression=[NSRegularExpression regularExpressionWithPattern:@"(?i)\\b(?:demo|sample)\\b|preview\\s+content|static\\s+tutorial\\s+preview|local\\s+tutorial\\s+project|no\\s+(?:account\\s+is\\s+connected|files\\s+opened|terminal\\s+process\\s+is\\s+running)" options:0 error:nil];
  return [expression firstMatchInString:text?:@"" options:0 range:NSMakeRange(0,text.length)] != nil;
}
static void CheckVisibleCopy(NSView* root) {
  for (NSView* view in Descendants(root)) if (DrawnWithinRoot(view,root)) {
    NSString* text=DrawnControlText(view);
    Check(!ContainsVisiblePlaceholder(text), [NSString stringWithFormat:@"Visible tutorial copy contains no fixture/disclaimer labels: %@",text]);
  }
}
static void CheckSpacesBodyCopy(RadiusSettingsOnboardingPage* page) {
  BOOL removedCopyAbsent=YES;
  for(NSView* view in Descendants(page.body)) {
    NSString* text=DrawnControlText(view);
    if([text localizedCaseInsensitiveContainsString:@"Includes saved passwords"] ||
       [text localizedCaseInsensitiveContainsString:@"macOS may ask you to unlock them"])
      removedCopyAbsent=NO;
  }
  Check(removedCopyAbsent,@"Choose your spaces omits the removed password/unlock sentence from its body");
}
static void CheckTutorialBrowserLayout(RadiusSettingsOnboardingPage* page) {
  Require(page.browserFocusedLayout && page.tutorialGlass, @"Tutorial uses the glass over its browser-focused page");
  Check(page.titleLabel.hidden && page.subtitleLabel.hidden && page.footer.hidden,
    @"The glass owns the intro copy and the walkthrough has no visible footer");
  NSButton* skip = page.tutorialSkipButton;
  Require([skip.title isEqual:@"Skip tutorial"], @"The tutorial exposes its skip button");
  RadiusSettingsGlassBackdrop* bubble = RadiusSettingsControlBackdrop(skip);
  Check(bubble.superview == page && NSEqualRects(bubble.frame, skip.frame) && [bubble hitTest:NSMakePoint(NSMidX(skip.frame), NSMidY(skip.frame))] == nil,
    @"The skip button has a decorative native glass backdrop");
  Check(NSMaxX(page.bounds) - NSMaxX(skip.frame) == RadiusSettingsPageInset &&
          NSMaxY(page.bounds) - NSMaxY(skip.frame) == RadiusSettingsPageInset &&
          [page hitTest:[page convertPoint:NSMakePoint(NSMidX(skip.frame), NSMidY(skip.frame)) toView:page.superview]] == skip,
    @"Skip reaches its bottom-right hit target above the glass through resizes");
  NSArray* demos=ViewsOfClass(page,RadiusSettingsNuxBrowserDemo.class);
  Require(demos.count==1,@"Tutorial has one browser whose full layout can be inspected");
  RadiusSettingsNuxBrowserDemo* demo=demos.firstObject;
  Check(NSEqualRects(page.tutorialGlass.frame, page.bounds),
    @"The glass covers the entire onboarding viewport, including the browser margins");
  Check(!page.bodyScroll.hasVerticalScroller && !page.bodyScroll.hasHorizontalScroller &&
          NSEqualSizes(page.body.frame.size, page.bodyScroll.contentView.bounds.size),
    @"The tutorial body fits the viewport without scrollbars or overflow");
  CGFloat viewportHeight=NSHeight(page.bodyScroll.contentView.bounds);
  Check(NSWidth(demo.frame)<=960.01 && NSWidth(demo.frame)<=NSWidth(page.body.bounds)*0.84+0.01 &&
    fabs(NSMidX(demo.frame)-NSMidX(page.body.bounds))<=0.5,
    [NSString stringWithFormat:@"Tutorial browser stays narrower and centered, including after resizing: preview %@ body %@ viewport %@",
      NSStringFromRect(demo.frame),NSStringFromRect(page.body.bounds),NSStringFromRect(page.bodyScroll.contentView.bounds)]);
  Check(fabs(NSWidth(demo.frame)-MIN(960,NSWidth(page.body.bounds)*0.84)) < 0.01 &&
    fabs(NSMidX(demo.frame)-NSMidX(page.body.bounds)) < 0.01,
    @"Tutorial uses the complete capped width with equal side margins, including fractional dimensions");
  Check(fabs(NSHeight(demo.frame)-MAX(0,viewportHeight-16)) < 0.01 && NSMinY(demo.frame) == 8,
    @"Narrowing the preview preserves the full available height and eight-point vertical insets");
  Check(NSHeight(demo.frame) >= viewportHeight-24 && NSHeight(demo.frame) <= viewportHeight,
    @"Browser uses the available tutorial height instead of fixed 430-point letterboxing");
  Check(NSContainsRect(NSInsetRect(page.bodyScroll.contentView.bounds,-1,-1),demo.frame),
    @"Complete tutorial browser fits the visible body without vertical scrolling");
  if(page.tutorialKeys){
    NSRect browser=[demo convertRect:demo.bounds toView:page];
    Check(fabs(NSMidX(page.tutorialKeys.frame) - NSMidX(browser)) < 0.01 &&
            fabs(NSMinY(page.tutorialKeys.frame) + 26 - NSMidY(browser)) < 0.01,
      @"Shortcut overlay remains centered on the browser across sizes and appearances");
    Check(page.footer.hidden && NSMinY(page.bodyScroll.frame) == 20 &&
            NSMaxY(page.bodyScroll.frame) == NSHeight(page.bounds) - 20,
      @"The browser gets equal top and bottom insets with no control band");
  }
  Check(NSEqualRects(demo.prototypeView.frame,demo.bounds) && NSEqualSizes(demo.prototypeView.bounds.size,demo.bounds.size),
    @"Actual native browser fills the tutorial view and reflows at 1:1 scale");
  CheckVisibleCopy(page);
}
static void CheckExistingPrototype(NSView* wrapper) {
  Require([wrapper respondsToSelector:@selector(prototypeView)], @"Browser wrapper exposes its actual embedded prototype");
  NSView* prototype = [wrapper valueForKey:@"prototypeView"];
  Require(prototype != nil, @"Browser preview must load the real Swift view, never the unavailable fallback");
  Class prototypeClass = NSClassFromString(@"RadiusNuxPrototypeView");
  Require(prototypeClass != Nil && [prototype isMemberOfClass:prototypeClass],
    @"The wrapper embeds the actual RadiusNuxPrototypeView Swift class");
  NSUInteger sidebars = 0;
  for (NSView* view in Descendants(prototype))
    if ([NSStringFromClass(view.class) containsString:@"RadiusImportSidebarView"]) sidebars++;
  Check(sidebars == 1, @"The Swift prototype contains the existing RadiusImportSidebarView, not replacement chrome");
  Check([prototype isDescendantOf:wrapper], @"The real Swift prototype is attached to its displayed wrapper");
  Check(!wrapper.window.visible, @"Swift preview remains in an unshown window");
}
static NSButton* Button(NSView* root, NSString* identifier) {
  for (NSButton* button in ViewsOfClass(root, NSButton.class)) if ([button.identifier isEqual:identifier]) return button;
  return nil;
}
static NSButton* ModalDefault(NSView* modal, SEL expected) {
  NSUInteger defaults = 0; NSButton* primary = nil;
  for (NSButton* button in ViewsOfClass(modal, NSButton.class)) {
    if (button.hidden || ![button.keyEquivalent isEqual:@"\r"]) continue;
    defaults++; primary = button;
    Check([button isKindOfClass:RadiusSettingsActionButton.class] && [(RadiusSettingsActionButton*)button hasReturnKeyBadge],
      @"Modal Return uses the shared visible key badge");
  }
  Check(defaults == 1 && primary.action == expected, @"Each modal has exactly one Return action for its current method");
  return primary;
}
static NSArray<NSDictionary*>* SemanticActions(void) {
  NSMutableArray* result = [NSMutableArray array];
  for (NSDictionary* action in actions) if (![action[@"type"] hasPrefix:@"analytics-"]) [result addObject:action];
  return result;
}
static void ExpectAction(NSDictionary* expected, NSString* reason) {
  Check(SemanticActions().count == 1 && [SemanticActions().firstObject isEqual:expected], reason);
  [actions removeAllObjects];
}
static void NoAction(NSString* reason) { Check(SemanticActions().count == 0, reason); [actions removeAllObjects]; }
static RadiusNuxWindowController* Controller(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* controller = [RadiusNuxWindowController new];
  controller.configuration = @{@"assets":@{}, @"agentHarnesses":@[], @"authenticatedHarnesses":@[]};
  controller.panel = [[NuxUnshownPanel alloc] initWithContentRect:NSMakeRect(0, 0, size.width, size.height)
    styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
  controller.panel.releasedWhenClosed = NO;
  // An explicit per-window appearance is not a system/application preference.
  controller.panel.appearance = [NSAppearance appearanceNamed:appearance];
  controller.sceneView = [[FlippedView alloc] initWithFrame:NSMakeRect(0, 0, size.width, size.height)];
  controller.panel.contentView = controller.sceneView;
  return controller;
}
static void Dispose(RadiusNuxWindowController* controller) {
  [controller invalidateTimers];
  Check(!controller.panel.visible, @"The native panel stayed hidden");
  controller.panel.delegate = nil; [controller.panel close]; controller.panel = nil;
}

static RadiusSettingsOnboardingPage* CheckPage(RadiusNuxWindowController* controller, NSString* phase, NSView* root = nil) {
  Check([controller.phase isEqual:phase], [@"Actual renderer sets phase " stringByAppendingString:phase]);
  NSArray* pages = ViewsOfClass(root ?: controller.currentSceneContainer, RadiusSettingsOnboardingPage.class);
  Require(pages.count == 1, [@"Renderer composes exactly one shared Settings onboarding page: " stringByAppendingString:phase]);
  RadiusSettingsOnboardingPage* page = pages.firstObject;
  [page layoutSubtreeIfNeeded];
  for(NSView* blank in @[page,page.body,page.bodyScroll.contentView,page.footer,page.progress,
      page.brandLabel,page.titleLabel,page.subtitleLabel])
    Check(RadiusNuxCanDragFromView(blank,page),[@"NUX whitespace/header/footer is draggable in " stringByAppendingString:phase]);
  for(NSView* view in Descendants(page)){
    if([view isKindOfClass:NSButton.class]||[view isKindOfClass:NSSlider.class]||
       [view isKindOfClass:RadiusSettingsColorField.class]||[view isKindOfClass:RadiusSettingsTextureSlider.class])
      Check(!RadiusNuxCanDragFromView(view,page),@"Buttons and pointer-driven color/material controls retain input instead of dragging the window");
  }
  Check([page isKindOfClass:RadiusSettingsPageView.class], @"Onboarding inherits the Settings page material");
  Check(page.titleLabel.stringValue.length > 0, @"The page has a readable title");
  Check(page.titleLabel.font.pointSize == (page.browserFocusedLayout ? 20 : 24) && page.subtitleLabel.font.pointSize == 13,
    @"Header typography uses the shared regular or compact system sizes");
  Check(NSContainsRect(controller.sceneView.bounds, page.frame), @"Page fits the requested viewport");
  Check(page.footer.hidden || NSContainsRect(page.bounds, page.footer.frame), @"A visible footer stays in the viewport");
  Check(NSMaxY(page.bodyScroll.frame) <= NSMinY(page.footer.frame), @"Scrollable body never covers footer actions");
  Check(NSWidth(page.body.bounds) <= NSWidth(page.bodyScroll.bounds), @"The body does not require horizontal scrolling");
  Check([page.progress.accessibilityRole isEqual:NSAccessibilityProgressIndicatorRole] && page.progress.accessibilityLabel.length > 0,
    @"Progress has a native accessibility role and label");
  NSDictionary* steps = @{@"splash":@0, @"intro":@0, @"auth":@1, @"welcome":@1,
    @"subscription":@2, @"import":@3, @"import-result":@3, @"appearance":@4,
    @"password-setup":@5, @"default-browser":@6};
  BOOL tutorial=[phase isEqual:@"intro"]||[phase isEqual:@"splash"];
  Check(tutorial?(page.progress.total==7&&page.progress.step<7):(page.progress.total == 7 && page.progress.step == [steps[phase] unsignedIntegerValue]),
    @"Tutorial groups terminals into seven lessons; opted-in setup ends at the seventh, default-browser step");
  Check(fabs(NSMidX(page.progress.frame) - NSWidth(page.footer.bounds)/2) < 0.01,
    @"Progress stays centered on the window, independent of CTA width");
  for (RadiusSettingsNuxBrowserDemo* demo in ViewsOfClass(page, RadiusSettingsNuxBrowserDemo.class))
    CheckExistingPrototype(demo);
  for (NSView* view in Descendants(page)) {
    if (view.hidden || NSIsEmptyRect(view.frame)) continue;
    // AppKit manages clipping/scroller internals. Check authored text and
    // controls against their own parent (documents can exceed the viewport).
    if (![view isKindOfClass:NSButton.class] && ![view isKindOfClass:NSTextField.class] &&
        ![view isKindOfClass:RadiusSettingsGroupView.class]) continue;
    if (![view.superview isKindOfClass:FlippedView.class] && ![view.superview isKindOfClass:RadiusSettingsGroupView.class]) continue;
    Check(NSContainsRect(NSInsetRect(view.superview.bounds, -1, -1), view.frame),
      [NSString stringWithFormat:@"%@ control %@ stays inside parent: %@ in %@", phase, view.identifier ?: NSStringFromClass(view.class),
        NSStringFromRect(view.frame), NSStringFromRect(view.superview.bounds)]);
  }
  for (NSButton* button in ViewsOfClass(page.footer, NSButton.class)) {
    Check([button isKindOfClass:RadiusSettingsActionButton.class], @"Footer actions reuse Settings buttons");
    Check(button.accessibilityLabel.length > 0, @"Footer actions have accessibility labels");
    if ([button isKindOfClass:RadiusSettingsNavigationButton.class])
      Check(NSMinX(button.frame) == 20, @"Shared footer Back remains at the leading edge");
    else Check([(RadiusSettingsActionButton*)button onboardingStyle], @"Footer actions opt into the shared neutral NUX style");
    if ([button.keyEquivalent isEqual:@"\r"])
      Check([(RadiusSettingsActionButton*)button hasReturnKeyBadge], @"An actionable Return shortcut has its visible key badge");
    Check(!NSIntersectsRect(button.frame, page.progress.frame), @"Footer actions do not overlap progress");
  }
  if (page.primaryButton && page.secondaryButton)
    Check(!NSIntersectsRect(page.primaryButton.frame, page.secondaryButton.frame), @"Primary and secondary footer actions do not overlap");
  if (controller.navigationBackButton && !controller.navigationBackButton.hidden) {
    Check([controller.navigationBackButton isKindOfClass:RadiusSettingsNavigationButton.class], @"Shell Back reuses Settings navigation");
    Check(NSContainsRect(controller.currentSceneContainer.bounds, controller.navigationBackButton.frame), @"Back remains in the visible scene");
    Check(NSMidX(controller.navigationBackButton.frame) == 38, @"Back chevron remains at the leading edge");
    Check(NSWidth(controller.navigationBackButton.frame)>=44 && NSHeight(controller.navigationBackButton.frame)>=44,
      @"Back has a generous full-rectangle click target");
    NSRect progressInScene = [page.progress convertRect:page.progress.bounds toView:controller.currentSceneContainer];
    Check(!NSIntersectsRect(progressInScene, controller.navigationBackButton.frame), @"Back and progress do not overlap");
  }
  Check(controller.navigationForwardButton == nil || controller.navigationForwardButton.hidden,
    @"There is no duplicate visible forward action");
  Check(!controller.panel.visible, @"Rendering never opens the panel");
  return page;
}

static NSDictionary* PasswordFixture(NSString* selected, BOOL busy, BOOL canContinue) {
  // The extra legacy key deliberately proves stale provider preferences cannot
  // restore a chooser or override the engine's canonical-import availability.
  return @{@"schemaVersion":@2, @"revision":@1, @"sessionId":@"synthetic-session", @"view":@"apple-import", @"selectedProviderId":selected,
    @"busy":@(busy), @"canContinue":@(canContinue),
    @"appleImport":@{@"source":@"apple-passwords", @"destination":@"radius-library", @"state":@"unavailable",
      @"reason":@"canonical-import-unavailable", @"canChooseFile":@NO, @"canConfirmImport":@NO,
      @"message":@"Import unavailable", @"detail":@"No records were accessed."},
    @"importSummary":@{@"message":@"", @"detail":@""}, @"error":@""};
}
static void PasswordScene(RadiusNuxWindowController* c, NSDictionary* fixture) {
  [c clearScene]; [c mergeConfigurationWithData:@{@"passwordSetup":fixture}]; [actions removeAllObjects];
  [c renderPasswordSetupScene]; NoAction(@"Password rendering performs no provider/import action");
  CheckPage(c, @"password-setup");
}
static void TestPasswordSetup(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* c = Controller(size, appearance);
  PasswordScene(c, PasswordFixture(@"later", NO, NO));
  NSView* root = c.currentSceneContainer;
  RadiusSettingsOnboardingPage* page = (RadiusSettingsOnboardingPage*)ViewsOfClass(root, RadiusSettingsOnboardingPage.class).firstObject;
  Check([page.titleLabel.stringValue isEqual:@"Import from Apple Passwords"], @"Password step is an Apple-to-Radius import, never provider selection");
  Check(ViewsOfClass(root, RadiusSettingsGroupView.class).count > 0, @"Apple import content uses shared Settings groups");
  for (NSButton* control in ViewsOfClass(root, NSButton.class)) {
    Check(![control.identifier hasPrefix:@"nux-password-choice-"], @"Removed password-manager preference buttons cannot reappear");
    Check(control.action == @selector(performPasswordSetupAction:), @"Apple unavailable page exposes only session-scoped navigation, never file or provider operations");
  }
  NSButton* stale = Button(root, @"nux-password-skip");
  Require(stale != nil && [stale isKindOfClass:RadiusSettingsActionButton.class], @"Unavailable Apple import offers the shared Skip action");
  Check(!stale.enabled && ![c canNavigateForward], @"Skip is gated until its current snapshot permits navigation");
  Check(Button(root, @"nux-password-continue") == nil && Button(root, @"nux-password-select") == nil,
    @"Unavailable import cannot be mistaken for active import or provider setup");
  [c performPasswordSetupAction:stale]; [c navigateForward:nil]; NoAction(@"Disabled navigation emits no import or provider action");
  [c navigateBackward:nil];
  ExpectAction(@{@"type":@"password-setup", @"operation":@"back", @"sessionId":@"synthetic-session"}, @"Back remains session-scoped");

  NSMutableDictionary* replacement = [PasswordFixture(@"radius", NO, YES) mutableCopy]; replacement[@"sessionId"] = @"replacement-session";
  PasswordScene(c, replacement);
  // Lie in provider metadata: the native page must remain fail-closed while the
  // canonical Apple importer is unavailable in this engine.
  page = (RadiusSettingsOnboardingPage*)ViewsOfClass(c.currentSceneContainer, RadiusSettingsOnboardingPage.class).firstObject;
  Check([page.titleLabel.stringValue isEqual:@"Import from Apple Passwords"], @"A stale provider preference cannot restore the removed chooser");
  Check(ViewsOfClass(page, SafariArchiveDropZoneView.class).count == 0, @"Unavailable Apple import never collects an export");
  BOOL unavailable = NO;
  for (NSTextField* label in ViewsOfClass(page, NSTextField.class))
    if ([label.identifier isEqual:@"nux-apple-import-status"]) unavailable = [label.stringValue containsString:@"isn’t available"];
  Check(unavailable, @"The unavailable canonical import is stated explicitly rather than advertised as connected");
  [c performPasswordSetupAction:stale]; NoAction(@"A stale rendered control cannot act on a replacement password session");
  Check(c.passwordSetupNextButton.enabled && [c.passwordSetupNextButton.identifier isEqual:@"nux-password-skip"], @"Authorized snapshot enables Skip only");
  [c navigateForward:nil];
  ExpectAction(@{@"type":@"password-setup", @"operation":@"skip", @"sessionId":@"replacement-session"}, @"Skip preserves the new session identity without granting credential access");

  PasswordScene(c, PasswordFixture(@"apple-passwords", YES, YES));
  for (NSButton* control in ViewsOfClass(c.currentSceneContainer, NSButton.class))
    if ([control.identifier hasPrefix:@"nux-password-"]) Check(!control.enabled, @"Busy password navigation is disabled");
  Check(![c canNavigateForward] && ![c canNavigateBackward], @"Busy state gates both navigation directions");
  [c navigateForward:nil]; [c navigateBackward:nil]; NoAction(@"Busy navigation emits no action");

  NSMutableDictionary* summary = [PasswordFixture(@"later", NO, NO) mutableCopy];
  summary[@"view"] = @"import-summary";
  summary[@"importSummary"] = @{@"message":@"Synthetic import was skipped", @"detail":@"No records were accessed."};
  PasswordScene(c, summary);
  NSArray<NSTextView*>* summaries = (id)ViewsOfClass(c.currentSceneContainer, NSTextView.class);
  Check(summaries.count == 1 && !summaries.firstObject.editable && summaries.firstObject.selectable &&
    [summaries.firstObject.string containsString:@"Synthetic import was skipped"], @"Legacy summary remains read-only and never collects credentials");
  Check(![c canNavigateBackward], @"Legacy result cannot navigate into repeating an import");
  [c navigateForward:nil];
  ExpectAction(@{@"type":@"password-setup", @"operation":@"show-choices", @"sessionId":@"synthetic-session"}, @"Legacy summary advances with its scoped compatibility action");
  NSMutableDictionary* missing = [PasswordFixture(@"radius", NO, YES) mutableCopy]; missing[@"sessionId"] = @"";
  PasswordScene(c, missing);
  Check(![c canNavigateForward], @"A missing session cannot continue");
  Dispose(c);
}

static void CheckFlatAuthForm(RadiusNuxWindowController* c, BOOL verification, BOOL hasError) {
  RadiusSettingsOnboardingPage* page = CheckPage(c, @"auth");
  NSView* form = c.authFormPane;
  Require([form isMemberOfClass:FlippedView.class] && [form.identifier isEqual:@"nux-auth-form"],
    @"Auth uses the flat existing view, not a replacement card");
  Check(ViewsOfClass(page.body, RadiusSettingsGroupView.class).count == 0 &&
    (!form.layer.backgroundColor || CGColorGetAlpha(form.layer.backgroundColor) == 0) && form.layer.shadowOpacity == 0,
    @"The form has no outer group, painted background or shadow behind the inputs");
  Check(NSWidth(form.bounds) == 400 && NSContainsRect(page.body.bounds, form.frame),
    @"Flat auth form stays 400 points wide and within the scrollable body");
  CGFloat baseHeight = verification ? 112 : c.authSignupMode ? 392 : 324;
  Check(NSHeight(form.bounds) == baseHeight + (hasError ? 60 : 0) && c.authErrorLabel.hidden == !hasError,
    @"The form reserves extra space only for a present error");
  Check(page.secondaryButton == nil && (verification
    ? page.primaryButton == c.authSubmitButton && c.authSubmitButton.superview == page.footer
    : page.primaryButton == nil && c.authSubmitButton.superview == form),
    @"Verification uses the footer; credentials retain one inline submit without duplicates");
  Require([c.authSubmitButton isKindOfClass:RadiusSettingsActionButton.class], @"Inline submit uses the actual shared Settings action");
  RadiusSettingsActionButton* submit = (RadiusSettingsActionButton*)c.authSubmitButton;
  NSUInteger returns = 0;
  for (NSButton* button in ViewsOfClass(page, NSButton.class)) if (!button.hidden && [button.keyEquivalent isEqual:@"\r"]) {
    returns++;
    Check(button == submit, @"Only the current auth submit owns Return");
  }
  Check(returns == 1 && submit.onboardingStyle && submit.prominent && submit.hasReturnKeyBadge &&
    submit.keyEquivalentModifierMask == 0 && [c activeForwardActionButton] == submit,
    @"Inline submit keeps the single shared Return badge and the controller's forward target");
  Check(submit.target == c && submit.action == (verification ? @selector(submitAuthVerificationCode:) : @selector(submitAuthForm:)),
    @"Inline submit preserves the credential or verification action for the current step");
  if(verification) {
    Check(NSHeight(submit.frame)==36 && NSWidth(submit.frame)<NSWidth(form.bounds) &&
      NSMaxX(submit.frame)==NSWidth(page.footer.bounds)-RadiusSettingsPageInset &&
      NSContainsRect(page.footer.bounds,submit.frame), @"Verification uses an intrinsic-width bottom-right footer action");
    Check(c.authVerificationHintLabel==page.subtitleLabel && c.authVerificationHintLabel.superview==page &&
      NSMinY(page.subtitleLabel.frame)-NSMaxY(page.titleLabel.frame)==10 &&
      [page.subtitleLabel.stringValue containsString:c.authVerificationEmail],
      @"The verification message sits directly below the heading, outside the code form");
  } else Check(NSWidth(submit.frame) == NSWidth(form.bounds) && NSHeight(submit.frame) == 40,
    @"Inline credentials submit aligns with the field column");
  NSArray* hosts = ViewsOfClass(form, RadiusNuxAuthFieldHost.class);
  Check(hosts.count == (verification ? 1 : 3), @"Auth reuses exactly its existing field hosts, including the hidden confirmation host");
  for (RadiusNuxAuthFieldHost* host in hosts) {
    Check(host.superview == form && NSHeight(host.frame) == 56 && NSWidth(host.frame) == NSWidth(form.bounds),
      @"Existing 56-point field hosts keep room for floating labels");
    Check(!host.inputField.bordered && !host.inputField.bezeled && !host.inputField.drawsBackground &&
      host.inputField.placeholderString.length == 0, @"Native inputs add no duplicate border, background or placeholder");
    Check(host.inputField.font.pointSize == 15 && host.inputField.delegate == host,
      @"Native inputs retain the system masking font and existing value listener");
    if (host.secureEntry) {
      Check([host.inputField isKindOfClass:NSSecureTextField.class] && host.revealedInputField != nil,
        @"Secure host keeps its canonical NSSecureTextField and reveal twin");
      Check(host.inputField.hidden != host.revealedInputField.hidden && !host.activeInputField.hidden &&
        host.revealsSecureText == host.inputField.hidden,
        @"Exactly one secure/revealed input is visible within each host");
      Check(!host.revealedInputField.bordered && !host.revealedInputField.bezeled && !host.revealedInputField.drawsBackground,
        @"The reveal twin also remains borderless and transparent");
    }
  }
  NSView* lastField = verification ? c.authVerificationCodeHost : c.authSignupMode ? c.authConfirmHost : c.authPasswordHost;
  CGFloat expectedGap = 12 + (hasError ? 60 : 0);
  if(!verification)Check(NSMinY(submit.frame)-NSMaxY(lastField.frame) == expectedGap,
    @"Submit stays beside the fields without retaining an empty error gap");
  if (hasError) Check(NSHeight(c.authErrorLabel.frame) == 48 && NSContainsRect(form.bounds, c.authErrorLabel.frame) &&
    !NSIntersectsRect([c.authErrorLabel convertRect:c.authErrorLabel.bounds toView:page], [submit convertRect:submit.bounds toView:page]), @"Visible error has room without covering submit");
  if (verification) {
    Check(c.authGoogleButton == nil && c.authGithubButton == nil && c.authModeButton == nil,
      @"Verification does not duplicate the credential form's social or account-switch controls");
    Check(c.authVerificationBackButton.superview == form &&
      [(RadiusSettingsActionButton*)c.authVerificationBackButton plain] && c.authVerificationBackButton.keyEquivalent.length == 0,
      @"Verification Back is a plain inline non-default action");
  } else {
    Check(NSHeight(c.authGoogleButton.frame) == 44 && NSHeight(c.authGithubButton.frame) == 44 &&
      NSMinY(c.authGoogleButton.frame) == 0 && NSMinY(c.authGithubButton.frame) == 0 &&
      !NSIntersectsRect(c.authGoogleButton.frame, c.authGithubButton.frame), @"Social actions share the compact top row");
    Check([c.authDividerLabel.stringValue isEqual:@"or use email"] &&
      NSMinY(c.authDividerLabel.frame) > NSMaxY(c.authGoogleButton.frame) &&
      NSMaxY(c.authDividerLabel.frame) < NSMinY(c.authEmailHost.frame) &&
      [c.authDividerLeftLine isKindOfClass:RadiusSettingsDividerView.class] &&
      [c.authDividerRightLine isKindOfClass:RadiusSettingsDividerView.class],
      @"The shared divider separates social sign-in from email");
    Check(c.authConfirmHost.hidden == !c.authSignupMode, @"Only signup shows confirmation");
    Check(c.authModeButton.superview == form && c.authSwitchPromptLabel.superview == form &&
      [(RadiusSettingsActionButton*)c.authModeButton plain] && c.authModeButton.keyEquivalent.length == 0 &&
      NSMinY(c.authModeButton.frame) > NSMaxY(submit.frame) &&
      fabs(NSMidY(c.authModeButton.frame)-NSMidY(c.authSwitchPromptLabel.frame)) <= 2 &&
      !NSIntersectsRect(c.authModeButton.frame, c.authSwitchPromptLabel.frame),
      @"Account switching stays a single plain inline row below submit");
    RadiusSettingsActionButton* switchButton=(RadiusSettingsActionButton*)c.authModeButton;
    Check(switchButton.compactInlineBackground&&NSHeight(switchButton.bounds)==32&&
      NSEqualRects([switchButton actionBackgroundRect],NSInsetRect(switchButton.bounds,8,4)),
      @"Account switch paints a tighter 24-point background without shrinking its hit target");
    Check(NSEqualRects([(RadiusSettingsActionButton*)c.authSubmitButton actionBackgroundRect],c.authSubmitButton.bounds),
      @"Compact account-switch feedback leaves primary buttons unchanged");
    NSTextField* prompt = c.authSwitchPromptLabel;
    NSTextFieldCell* promptCell = (NSTextFieldCell*)prompt.cell;
    NSString* expectedPrompt = c.authSignupMode ? @"Already have an account?" : @"Don't have an account?";
    NSSize fullText = [expectedPrompt sizeWithAttributes:@{NSFontAttributeName:prompt.font}];
    NSRect drawable = [promptCell drawingRectForBounds:prompt.bounds];
    Check([prompt.stringValue isEqual:expectedPrompt] && prompt.maximumNumberOfLines == 1 &&
      promptCell.usesSingleLineMode && !promptCell.wraps &&
      [prompt.stringValue rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location == NSNotFound,
      @"Both account-switch prompts remain complete single-line strings after mode changes");
    Check(NSWidth(drawable)+0.5 >= fullText.width && NSHeight(drawable)+0.5 >= fullText.height &&
      prompt.preferredMaxLayoutWidth+0.5 >= fullText.width,
      @"The actual label-cell drawing bounds fit the complete account-switch prompt without clipping");
    Check(NSContainsRect(form.bounds, prompt.frame) &&
      fabs(NSMidX(NSUnionRect(prompt.frame,c.authModeButton.frame))-NSMidX(form.bounds)) <= 0.5,
      @"The complete prompt and action fit together as a centered inline row");
  }
}

static void CheckAuthProviderGlyphs(RadiusNuxWindowController* c, NSString* appearance) {
  for (NSButton* raw in @[c.authGoogleButton, c.authGithubButton]) {
    Require([raw isKindOfClass:RadiusSettingsAuthProviderButton.class], @"Provider identity uses the shared Settings provider subclass");
    RadiusSettingsAuthProviderButton* button = (RadiusSettingsAuthProviderButton*)raw;
    BOOL google = button == c.authGoogleButton;
    Check(!button.onboardingStyle && !button.prominent && button.keyEquivalent.length == 0,
      @"Social actions use centered image/title painting and never compete for Return");
    Check(button.target == c && button.action == (google ? @selector(startGoogleAuth:) : @selector(startGitHubAuth:)) &&
      [button.accessibilityLabel isEqual:google ? @"Continue with Google" : @"Continue with GitHub"],
      @"Provider buttons retain exact OAuth targets and accessible identity");
    Require(button.image != nil && button.image.size.width > 0 && button.image.size.height > 0,
      @"Both provider glyphs load in the current light or dark appearance");
    NSBitmapImageRep* bitmap = [[NSBitmapImageRep alloc] initWithData:button.image.TIFFRepresentation];
    Require(bitmap != nil, @"Provider glyph can be rendered into an in-memory bitmap without any display");
    NSUInteger opaque = 0, chromatic = 0; CGFloat brightness = 0;
    for (NSInteger y = 0; y < bitmap.pixelsHigh; y++) for (NSInteger x = 0; x < bitmap.pixelsWide; x++) {
      NSColor* color = [[bitmap colorAtX:x y:y] colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
      if (!color || color.alphaComponent < 0.75) continue;
      opaque++; brightness += (color.redComponent + color.greenComponent + color.blueComponent)/3;
      if (MAX(color.redComponent, MAX(color.greenComponent,color.blueComponent))-
          MIN(color.redComponent, MIN(color.greenComponent,color.blueComponent)) > 0.2) chromatic++;
    }
    Require(opaque > 0, @"Provider glyph is painted, not an empty image object");
    if (google) Check(button.image == RadiusNuxAuthProviderIconImage(RadiusNuxAuthProviderIconGoogle) && chromatic > opaque/4,
      @"Google retains the existing multicolor SVG rather than a monochrome replacement");
    else Check([appearance isEqual:NSAppearanceNameDarkAqua] ? brightness/opaque > 0.9 : brightness/opaque < 0.2,
      @"GitHub's existing SVG uses light ink on dark backgrounds and dark ink on light backgrounds");
  }
}

static void CheckAuthFieldPointerTargets(RadiusNuxWindowController* c) {
  for (RadiusNuxAuthFieldHost* host in @[c.authEmailHost,c.authPasswordHost,c.authConfirmHost]) {
    if(host.hidden)continue;
    NSString* original=host.inputField.stringValue;
    for(NSNumber* revealed in host.secureEntry?@[@NO,@YES]:@[@NO]) {
      [host applyRevealsSecureText:revealed.boolValue];
      for(NSString* value in @[@"",@"synthetic-field-value"]) {
        [c.panel makeFirstResponder:nil];[host setInputStringValue:value];
        for(CGFloat x : {1.0,7.0,14.0,NSWidth(host.bounds)/2,NSWidth(host.bounds)-45,NSWidth(host.bounds)-1})
          for(CGFloat y : {1.0,7.0,19.0,28.0,48.0,NSHeight(host.bounds)-1}) {
            NSEvent* down=[NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
              location:[host convertPoint:NSMakePoint(x,y) toView:nil] modifierFlags:0 timestamp:0
              windowNumber:c.panel.windowNumber context:nil eventNumber:1 clickCount:1 pressure:1];
            NSView* hit=RadiusNuxHitViewForMouseEvent(down);
            BOOL eye=host.secureEntry&&NSPointInRect(NSMakePoint(x,y),host.revealButton.frame);
            Check(hit==(eye?(NSView*)host.revealButton:host),@"Every unfocused field pixel routes to focus or the eye, including label and outer padding");
            Check(!RadiusNuxCanDragFromView(hit,c.panel.contentView),@"Field clicks never turn into window drags");
            if(eye)Check(([host.revealButton.cell hitTestForEvent:down inRect:host.revealButton.bounds ofView:host.revealButton]&NSCellHitTrackableArea)!=0,
              @"Eye cell tracks the full expanded target, not only icon pixels");
          }
        [c.panel makeFirstResponder:host.activeInputField];
        NSText* editor=host.activeInputField.currentEditor;
        Require(editor!=nil,@"Native field editor is available for focused hit-testing");
        [editor setSelectedRange:NSMakeRange(0,value.length)];
        NSEvent* padding=[NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
          location:[host convertPoint:NSMakePoint(2,2) toView:nil] modifierFlags:0 timestamp:0
          windowNumber:c.panel.windowNumber context:nil eventNumber:1 clickCount:1 pressure:1];
        [host focusInputWithEvent:padding];
        Check(NSEqualRanges(editor.selectedRange,NSMakeRange(0,value.length)),@"Padding clicks preserve an existing caret/selection");
        NSPoint p=NSMakePoint(NSMidX(host.activeInputField.frame),NSMidY(host.activeInputField.frame));
        NSView* hit=[host hitTest:[host convertPoint:p toView:host.superview]];
        Check(hit==editor||[hit isDescendantOf:(NSView*)editor],@"Editing-area hits reach the native text editor for selection and caret placement");
        if(host.secureEntry){
          [host applyRevealsSecureText:!revealed.boolValue];
          Check(NSEqualRanges(host.activeInputField.currentEditor.selectedRange,NSMakeRange(0,value.length)),
            @"Showing or hiding a password preserves the active text selection");
          [host applyRevealsSecureText:revealed.boolValue];
        }
        [c.panel makeFirstResponder:nil];
      }
    }
    if(host.secureEntry)Check(NSWidth(host.revealButton.frame)==44&&NSHeight(host.revealButton.frame)==44,
      @"The visibility toggle has a comfortable 44-point target without larger artwork");
    [host setEnabled:NO];
    NSPoint parentPoint=[host convertPoint:NSMakePoint(2,2) toView:host.superview];
    Check([host hitTest:parentPoint]==host,@"Disabled field padding still blocks window dragging");
    if(host.secureEntry){
      NSEvent* down=[NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
        location:[host.revealButton convertPoint:NSMakePoint(1,1) toView:nil] modifierFlags:0 timestamp:0
        windowNumber:c.panel.windowNumber context:nil eventNumber:1 clickCount:1 pressure:1];
      Check([host.revealButton.cell hitTestForEvent:down inRect:host.revealButton.bounds ofView:host.revealButton]==NSCellHitNone,
        @"Disabled reveal target cannot track or toggle");
    }
    [host setEnabled:YES];[host applyRevealsSecureText:NO];[host setInputStringValue:original];
  }
}

static void TestAuth(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* c = Controller(size, appearance);
  for (NSString* mode in @[@"signup", @"signin"]) {
    c.nuxTutorialStep=12;c.nuxTutorialPaused=NO;
    [c renderAuthFormSceneWithMode:mode email:@"synthetic@example.invalid" error:@"" busy:NO];
    [actions removeAllObjects];
    NSButton* back=c.navigationBackButton;
    Check(back.enabled&&back.action==@selector(navigateBackward:),@"Account Back is enabled and targets onboarding navigation");
    for (CGFloat x : {1.0, 8.0, 22.0, 36.0, 43.0}) for (CGFloat y : {1.0, 8.0, 22.0, 36.0, 43.0}) {
      NSPoint windowPoint=[back convertPoint:NSMakePoint(x,y) toView:nil];
      NSView* root=c.panel.contentView;
      NSPoint parentPoint=[root.superview convertPoint:windowPoint fromView:nil];
      NSView* hit=[root hitTest:parentPoint];
      Check(hit==back,@"The full Back rectangle receives pointer hits, not just its chevron");
      Check(!RadiusNuxCanDragFromView(hit,root),@"Back clicks never become window drags");
      NSEvent* down=[NSEvent mouseEventWithType:NSEventTypeLeftMouseDown location:windowPoint
        modifierFlags:0 timestamp:0 windowNumber:c.panel.windowNumber context:nil eventNumber:1 clickCount:1 pressure:1];
      Check(RadiusNuxHitViewForMouseEvent(down)==back,@"Window drag routing resolves the same Back control in a flipped scene");
      Check(([back.cell hitTestForEvent:down inRect:back.bounds ofView:back]&NSCellHitTrackableArea)!=0,
        @"The Back cell tracks clicks across its full rectangle");
    }
    // Cell-level checks exercise the pointer contract performClick: bypasses.
    NSPoint click=[back convertPoint:NSMakePoint(2,2) toView:nil];
    NSEvent* down=[NSEvent mouseEventWithType:NSEventTypeLeftMouseDown location:click
      modifierFlags:0 timestamp:0 windowNumber:c.panel.windowNumber context:nil eventNumber:2 clickCount:1 pressure:1];
    back.enabled=NO;
    Check([back.cell hitTestForEvent:down inRect:back.bounds ofView:back]==NSCellHitNone,
      @"A disabled Back button cannot track or trigger navigation");
    back.enabled=YES;
    NSEvent* outside=[NSEvent mouseEventWithType:NSEventTypeLeftMouseUp
      location:[back convertPoint:NSMakePoint(-4,-4) toView:nil] modifierFlags:0 timestamp:.01
      windowNumber:c.panel.windowNumber context:nil eventNumber:4 clickCount:1 pressure:0];
    Check([back.cell hitTestForEvent:outside inRect:back.bounds ofView:back]==NSCellHitNone,
      @"Back does not capture pointer events beyond its visible target");
    [back performClick:nil];
    Check([c.phase isEqual:@"splash"] && c.nuxTutorialStep == 0 && !c.nuxTutorialPaused,
      @"Account Back replays the tutorial from the beginning");
    NSTimeInterval elapsed=c.nuxTutorialElapsed;
    c.nuxTutorialLastTick=CACurrentMediaTime()-10;
    [c.nuxTutorialPlaybackTimer fire];
    Check([c.phase isEqual:@"splash"] && c.nuxTutorialElapsed == elapsed, @"Returned tutorial waits while the window is hidden");
    NoAction(@"Back never starts authentication directly");
    [actions removeAllObjects];
    BOOL startupEmitted = c.startupAnimationCompletionEmitted;
    [c renderAuthFormSceneWithMode:mode email:@"synthetic@example.invalid" error:@"" busy:NO];
    if (!startupEmitted) ExpectAction(@{@"type":@"startup-animation-complete"}, @"Initial auth render emits only startup completion, never an auth/provider request");
    else NoAction(@"Auth rerender never authenticates or opens an OAuth provider");
    CheckFlatAuthForm(c, NO, NO);
    CheckAuthFieldPointerTargets(c);
    CheckAuthProviderGlyphs(c, appearance);
    for (NSButton* button in @[c.authGoogleButton, c.authGithubButton, c.authSubmitButton, c.authModeButton]) {
      Check(!button.mouseDownCanMoveWindow,@"Auth controls opt out of AppKit background dragging");
      for (CGFloat x : {1.0, NSWidth(button.bounds)/2, NSWidth(button.bounds)-1})
        for (CGFloat y : {1.0, NSHeight(button.bounds)/2, NSHeight(button.bounds)-1}) {
          NSEvent* down=[NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
            location:[button convertPoint:NSMakePoint(x,y) toView:nil] modifierFlags:0 timestamp:0
            windowNumber:c.panel.windowNumber context:nil eventNumber:1 clickCount:1 pressure:1];
          NSView* hit=RadiusNuxHitViewForMouseEvent(down);
          Check(hit==button && !RadiusNuxCanDragFromView(hit,c.panel.contentView),
            @"Auth button padding belongs to the control, never to window dragging");
          Check(([button.cell hitTestForEvent:down inRect:button.bounds ofView:button]&NSCellHitTrackableArea)!=0,
            [NSString stringWithFormat:@"%@ tracks its entire painted rectangle, including padding",button.title]);
        }
      NSEvent* (^pointer)(NSEventType,NSPoint)=^NSEvent*(NSEventType type,NSPoint point) {
        return [NSEvent mouseEventWithType:type location:[button convertPoint:point toView:nil]
          modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:c.panel.windowNumber
          context:nil eventNumber:1 clickCount:1 pressure:type==NSEventTypeLeftMouseUp?0:1];
      };
      NSEvent* down=pointer(NSEventTypeLeftMouseDown,NSMakePoint(2,2));
      button.enabled=NO;
      Check([button.cell hitTestForEvent:down inRect:button.bounds ofView:button]==NSCellHitNone,
        @"Disabled auth buttons cannot track clicks even in their expanded target");
      button.enabled=YES;
      NSEvent* outside=pointer(NSEventTypeLeftMouseUp,NSMakePoint(-4,-4));
      Check([button.cell hitTestForEvent:outside inRect:button.bounds ofView:button]==NSCellHitNone,
        @"Auth hit targets never extend beyond their control bounds");
      for (NSEventType type : {NSEventTypeLeftMouseDragged,NSEventTypeLeftMouseUp}) {
        Check(([button.cell hitTestForEvent:pointer(type,NSMakePoint(3,3)) inRect:button.bounds ofView:button]
          &NSCellHitTrackableArea)!=0,@"Small pointer movement retains the same native tracking target");
        Check([button.cell hitTestForEvent:pointer(type,NSMakePoint(-4,-4)) inRect:button.bounds ofView:button]==NSCellHitNone,
          @"Drag-out and release-outside are outside the native tracking target");
      }
    }
    Check([c.authSubmitButton isKindOfClass:RadiusSettingsActionButton.class] &&
      [c.authGoogleButton isKindOfClass:RadiusSettingsActionButton.class] &&
      [c.authGithubButton isKindOfClass:RadiusSettingsActionButton.class], @"Auth actions reuse Settings buttons");
    Check([c.authPasswordField isKindOfClass:NSSecureTextField.class], @"Password entry remains a secure native text field");
    Check([c.authEmailField.stringValue isEqual:@"synthetic@example.invalid"], @"Auth rendering preserves the supplied email");
    c.authEmailField.stringValue = @""; [c submitAuthForm:nil];
    Check([c.authErrorLabel.stringValue isEqual:@"Enter your email and password."], @"Empty auth form retains local validation");
    NoAction(@"Invalid credentials do not reach the auth callback");
    CheckFlatAuthForm(c, NO, YES);
    [c showAuthError:@""];
    CheckFlatAuthForm(c, NO, NO);
    [c setAuthBusy:YES];
    Check(!c.authSubmitButton.enabled && !c.authGoogleButton.enabled && !c.authGithubButton.enabled, @"Busy auth gates submit and OAuth controls");
    [c submitAuthForm:nil]; NoAction(@"Busy submit is inert");
    CheckFlatAuthForm(c, NO, NO);
    [c setAuthBusy:NO]; Check(c.authSubmitButton.enabled, @"Auth submit recovers when no longer busy");
    [(RadiusNuxAuthFieldHost*)c.authEmailHost setInputStringValue:@" synthetic@example.invalid "];
    for (NSString* provider in @[@"GoogleOAuth", @"GitHubOAuth"]) {
      NSButton* social = [provider isEqual:@"GoogleOAuth"] ? c.authGoogleButton : c.authGithubButton;
      [social performClick:nil];
      ExpectAction(@{@"type":@"auth-oauth", @"provider":provider, @"mode":mode, @"email":@"synthetic@example.invalid"},
        @"Each explicit social action emits only its correct OAuth callback, never a password");
      Check(c.authBusy && !c.authGoogleButton.enabled && !c.authGithubButton.enabled && !c.authSubmitButton.enabled,
        @"OAuth makes every auth submission unavailable until completion");
      [c startGoogleAuth:nil]; [c startGitHubAuth:nil]; [c submitAuthForm:nil];
      NoAction(@"Busy social and password targets cannot duplicate the OAuth request");
      [c setAuthBusy:NO];
    }
    CheckAuthProviderGlyphs(c, appearance);
  }
  [(RadiusNuxAuthFieldHost*)c.authEmailHost setInputStringValue:@"edited@example.invalid"];
  [(RadiusNuxAuthFieldHost*)c.authPasswordHost setInputStringValue:@"synthetic-only-not-a-real-password"];
  NSTextField* originalEmail = c.authEmailField;
  NSSecureTextField* originalPassword = c.authPasswordField;
  [c toggleAuthMode:nil];
  Check(c.authSignupMode && c.authEmailField == originalEmail && c.authPasswordField == originalPassword,
    @"Sign-in to signup reuses edited native fields rather than replacing them");
  Check([c.authEmailField.stringValue isEqual:@"edited@example.invalid"] &&
    [c.authPasswordField.stringValue isEqual:@"synthetic-only-not-a-real-password"], @"Auth mode switch preserves edited email and password");
  CheckFlatAuthForm(c, NO, NO);
  [(RadiusNuxAuthFieldHost*)c.authConfirmHost setInputStringValue:@"synthetic-confirmation"];
  RadiusNuxAuthFieldHost* passwordHost = (RadiusNuxAuthFieldHost*)c.authPasswordHost;
  RadiusNuxAuthFieldHost* confirmHost = (RadiusNuxAuthFieldHost*)c.authConfirmHost;
  [passwordHost.revealButton performClick:nil];
  Check(passwordHost.revealsSecureText && confirmHost.revealsSecureText &&
    [passwordHost.revealedInputField.stringValue isEqual:originalPassword.stringValue],
    @"The existing reveal action switches both secure hosts without replacing canonical fields");
  CheckFlatAuthForm(c, NO, NO);
  passwordHost.revealedInputField.objectValue = @"synthetic-only-edited-while-revealed";
  Check([originalPassword.stringValue isEqual:@"synthetic-only-edited-while-revealed"],
    @"Programmatic/autofill-style value changes still mirror into the canonical secure field");
  [passwordHost.revealButton performClick:nil];
  Check(!passwordHost.revealsSecureText && !confirmHost.revealsSecureText &&
    !originalPassword.hidden && passwordHost.revealedInputField.hidden,
    @"Hiding a revealed password restores the one native secure input");
  [passwordHost setInputStringValue:@"synthetic-only-not-a-real-password"];
  [c submitAuthForm:nil];
  Check([c.authErrorLabel.stringValue isEqual:@"Passwords do not match."] && !c.authBusy,
    @"Signup mismatch validation remains local after reveal and layout changes");
  NoAction(@"Reveal, autofill-style edits and mismatched confirmation send no credentials");
  CheckFlatAuthForm(c, NO, YES);
  [c toggleAuthMode:nil];
  Check(!c.authSignupMode && c.authConfirmHost.hidden && c.authConfirmField.stringValue.length == 0,
    @"Switching to sign-in clears and hides confirmation only");
  Check(c.authPasswordField == originalPassword && [c.authPasswordField.stringValue isEqual:@"synthetic-only-not-a-real-password"],
    @"Switching back preserves the secure password field and its value");
  NoAction(@"Editing and switching auth modes emits no authentication/provider request");
  CheckFlatAuthForm(c, NO, NO);
  CheckAuthProviderGlyphs(c, appearance);
  NuxUnshownPanel* motionPanel=(NuxUnshownPanel*)c.panel;
  motionPanel.simulateVisibleForAuthMotion=YES;
  NSView* originalForm=c.authFormPane;
  BOOL reduced=NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
  for(NSUInteger toggle=0;toggle<4;toggle++){
    [c toggleAuthMode:nil];
    Check(c.authFormPane==originalForm&&c.authEmailField==originalEmail&&c.authPasswordField==originalPassword,
      @"Rapid account-mode changes retain the actual form and secure inputs");
    Check([c.authPasswordField.stringValue isEqual:@"synthetic-only-not-a-real-password"],@"Animated transitions preserve the typed password");
    if(!reduced){
      CAAnimation* movement=[c.authFormPane.layer animationForKey:@"nux-auth-position"];
      CAAnimation* fade=[c.authConfirmHost.layer animationForKey:@"nux-auth-confirm"];
      Check(!movement&&(!c.authSignupMode||(fade&&fabs(fade.duration-RadiusInteractionDuration)<0.0001)),
        @"Interactive frames never diverge from painted positions; only incoming confirmation fades for 80 ms");
    }
    Check(c.authConfirmField.enabled==c.authSignupMode,@"Fading confirmation stops accepting input immediately in sign-in mode");
  }
  [c finishAuthModeTransition:c.authModeTransitionGeneration confirmation:c.authConfirmHost];
  Check(!c.authSignupMode&&c.authConfirmHost.hidden,@"Stale animation completions cannot restore confirmation after rapid toggles");
  [c toggleAuthMode:nil];
  [c finishAuthModeTransition:c.authModeTransitionGeneration-1 confirmation:c.authConfirmHost];
  Check(c.authSignupMode&&!c.authConfirmHost.hidden,@"An older sign-in fade cannot hide the new signup confirmation");
  [c toggleAuthMode:nil];
  [c finishAuthModeTransition:c.authModeTransitionGeneration confirmation:c.authConfirmHost];
  motionPanel.simulateVisibleForAuthMotion=NO;
  NoAction(@"Animated mode switches never submit credentials");
  [c.authSubmitButton performClick:nil];
  ExpectAction(@{@"type":@"auth-password", @"mode":@"signin", @"email":@"edited@example.invalid",
    @"password":@"synthetic-only-not-a-real-password"}, @"The single inline submit preserves the existing synthetic password-auth contract");
  Check(c.authBusy && !passwordHost.revealButton.enabled, @"Password submission disables reveal along with form controls");
  [passwordHost toggleRevealSecureText:nil]; [c submitAuthForm:nil];
  Check(!passwordHost.revealsSecureText, @"A busy secure host cannot be revealed by a stale action");
  NoAction(@"Repeated inline password submission is ignored while busy");
  [c clearScene];
  [c renderAuthFormSceneWithMode:@"signup" email:@"synthetic@example.invalid" error:@"" busy:NO authStep:@"verify-email"];
  CheckFlatAuthForm(c, YES, NO); Require(c.authVerificationCodeField != nil, @"Verification renderer supplies a code field");
  [actions removeAllObjects]; [c submitAuthVerificationCode:nil];
  Check([c.authErrorLabel.stringValue isEqual:@"Enter the verification code from your email."], @"Empty verification retains local validation");
  NoAction(@"Empty verification never calls an auth service");
  CheckFlatAuthForm(c, YES, YES);
  [c showAuthError:@""]; CheckFlatAuthForm(c, YES, NO);
  c.authVerificationCodeField.stringValue=@"123456";
  [c.authSubmitButton performClick:nil];
  ExpectAction(@{@"type":@"auth-verify-email",@"code":@"123456"}, @"Footer verification preserves the existing code submission contract");
  Check(c.authBusy && !c.authSubmitButton.enabled && !c.authVerificationBackButton.enabled,
    @"Verification disables its footer submit and Back while pending");
  CheckFlatAuthForm(c,YES,NO);
  [c submitAuthVerificationCode:nil];NoAction(@"Busy verification cannot submit twice");
  [c updateAuthFormWithEmail:@"updated@example.invalid" error:@"That code has expired." busy:NO];
  CheckFlatAuthForm(c,YES,YES);
  [c showAuthError:@""];
  [c.authVerificationBackButton performClick:nil];
  ExpectAction(@{@"type":@"auth-verification-back"}, @"Inline verification Back preserves its existing callback");
  Dispose(c);
}

static void CheckPassiveChatHost(RadiusSettingsNuxChatView* chat) {
  Require([chat isMemberOfClass:RadiusSettingsNuxChatView.class] &&
    [chat isKindOfClass:RadiusSettingsNuxTerminalView.class], @"Chat reuses the passive terminal WebKit lifecycle boundary");
  Require(chat.webView != nil && [NSStringFromClass(chat.webView.class) isEqual:@"RadiusNuxPassiveWebView"],
    @"Chat embeds the actual passive WKWebView subclass");
  Check(!chat.acceptsFirstResponder && [chat hitTest:NSMakePoint(10,10)] == nil &&
    !chat.webView.acceptsFirstResponder && !chat.webView.canBecomeKeyView && [chat.webView hitTest:NSMakePoint(10,10)] == nil,
    @"Neither the chat wrapper nor WebKit takes focus, Tab traversal or pointer input");
  Check(!chat.webView.configuration.websiteDataStore.persistent && chat.webView.navigationDelegate == chat &&
    chat.webView.UIDelegate == nil && chat.webView.configuration.userContentController.userScripts.count == 0,
    @"Chat has ephemeral WebKit storage and no injected integration scripts or UI delegate");
  if(!NSEqualRects(chat.webView.frame,chat.bounds))fprintf(stderr,"Chat viewport: web=%s bounds=%s\n",NSStringFromRect(chat.webView.frame).UTF8String,NSStringFromRect(chat.bounds).UTF8String);
  Check(chat.webView.superview == chat && NSEqualRects(chat.webView.frame, chat.bounds),
    @"WebKit fills the chat viewport without replacement native message controls");
  for (NSView* view in chat.subviews)
    Check(view == chat.webView || view == chat.unavailableLabel,
      @"Chat wrapper contains only WebKit and its truthful unavailable label");
  Check([chat previewDocumentName] && [[chat previewDocumentName] isEqual:@"ChatPreview.html"] &&
    [[chat previewStateKey] isEqual:@"nuxChatState"] && [[chat previewReadyTitle] isEqual:@"RadiusChatReady"] &&
    [[chat previewFailureTitle] isEqual:@"RadiusChatFailed"], @"Chat uses its own document and readiness namespace, not Ghostty's");
}

static void CheckAgentChatPane(RadiusSettingsNuxBrowserDemo* demo) {
  NSArray* chats = ViewsOfClass(demo.demoCanvas, RadiusSettingsNuxChatView.class);
  if(demo.beat==2&&demo.chatView)Check(demo.chatView.superview==demo&&demo.chatView.alphaValue==0,
    @"The upcoming chat is attached but invisible behind the stage");
  BOOL agentBeat = demo.showsSampleContent && (demo.beat == 3 || demo.beat == 4);
  Check(chats.count == (agentBeat ? 1 : 0), @"Chat is visible only while its tab is selected");
  for (NSView* view in Descendants(demo))
    Check(![view.identifier isEqual:@"nux-demo-agent-composer"], @"The old AppKit agent composer is absent");
  if (!agentBeat) return;
  Require(chats.count == 1, @"Agent tutorial requires one real chat host");
  RadiusSettingsNuxChatView* chat = chats.firstObject;
  CheckPassiveChatHost(chat);
  Check(chat == demo.chatView && chat.showsResult == (demo.beat == 4),
    @"The working and result beats select the correct chat document state");
  NSView* prototype = demo.prototypeView;
  Require([prototype respondsToSelector:NSSelectorFromString(@"splitContentFrames")] &&
    [prototype respondsToSelector:NSSelectorFromString(@"nativeSplitHeaderViews")] &&
    [prototype respondsToSelector:NSSelectorFromString(@"nativeSplitRowView")],
    @"Actual native split exposes its viewport and header diagnostics");
  NSArray<NSValue*>* contents = [prototype valueForKey:@"splitContentFrames"];
  NSArray<NSView*>* headers = [prototype valueForKey:@"nativeSplitHeaderViews"];
  NSView* split = [prototype valueForKey:@"nativeSplitRowView"];
  Require(contents.count == 2 && headers.count == 2 && split != nil, @"Both agent beats reuse the real two-pane native split");
  Check(chat.superview == prototype.superview && NSEqualRects(chat.frame, contents[1].rectValue) &&
    NSContainsRect([demo browserContentFrame], chat.frame), @"Chat fills exactly the right native content viewport");
  Check([NSStringFromClass(headers[1].class) hasSuffix:@".RadiusNativeSplitTitleHeader"] &&
    !NSIntersectsRect(headers[1].frame, chat.frame), @"The real native Chat title bar remains outside the WebKit surface");
  NSUInteger segments = 0;
  for (NSView* child in Descendants(split))
    if ([NSStringFromClass(child.class) hasSuffix:@".RadiusNativeSplitSegmentView"]) segments++;
  Check(segments == 2 && [split hitTest:NSMakePoint(10,10)] == nil, @"Actual split-row segments remain present and passive");
  // The hidden host may start an asynchronous load; it cannot prove HTML paint
  // or ready state. Capture validation owns that assertion.
}

static void TestWindowlessChatContract(void) {
  RadiusSettingsNuxChatView* chat = [[RadiusSettingsNuxChatView alloc] initWithFrame:NSMakeRect(0,0,400,420)];
  CheckPassiveChatHost(chat);
  chat.frame=NSMakeRect(0,0,333.25,419.75);
  CheckPassiveChatHost(chat);
  Check(chat.window == nil && chat.activeNavigation == nil && chat.loadGeneration == 0 && !chat.terminalReady,
    @"Constructing a windowless chat does not load HTML or claim readiness");
  NSString* templateHTML = @"<html data-radius-theme=\"light\" data-radius-chat-state=\"working\"><body>Fixture</body></html>";
  Check([[chat preparePreviewHTML:templateHTML] isEqual:templateHTML], @"Working-state preparation preserves the document");
  chat.showsResult = YES;
  NSString* resultHTML = [chat preparePreviewHTML:templateHTML];
  Check([resultHTML containsString:@"data-radius-chat-state=\"result\""] &&
    [resultHTML containsString:@"data-radius-theme=\"light\""], @"Result-state preparation changes only the chat state marker");
  chat.showsResult = NO;
  [chat webView:chat.webView didFinishNavigation:nil];
  [chat checkTerminalState];
  Check(chat.activeNavigation == nil && chat.loadGeneration == 0 && !chat.terminalReady,
    @"Windowless state changes and absent navigation cannot report a ready React document");
}

// Selector-compatible metadata only: never create a navigation or fetch a URL.
@interface NuxNavigationFrameFixture : NSObject
@property(nonatomic, getter=isMainFrame) BOOL mainFrame;
@end
@implementation NuxNavigationFrameFixture
@end
@interface NuxNavigationActionFixture : NSObject
@property(nonatomic, strong) NuxNavigationFrameFixture* targetFrame;
@property(nonatomic, strong) NSURLRequest* request;
@property(nonatomic) WKNavigationType navigationType;
@end
@implementation NuxNavigationActionFixture
@end

static void TestPassiveChatNavigationPolicy(void) {
  RadiusSettingsNuxChatView* chat = [[RadiusSettingsNuxChatView alloc] initWithFrame:NSMakeRect(0,0,400,420)];
  NSArray<NSDictionary*>* cases = @[
    @{@"url":@"about:blank", @"main":@YES, @"type":@(WKNavigationTypeOther), @"pending":@NO, @"allow":@NO},
    @{@"url":@"about:blank", @"main":@YES, @"type":@(WKNavigationTypeOther), @"pending":@YES, @"allow":@YES},
    @{@"url":@"about:blank", @"main":@NO, @"type":@(WKNavigationTypeOther), @"pending":@YES, @"allow":@NO},
    @{@"url":@"about:blank", @"main":@YES, @"type":@(WKNavigationTypeLinkActivated), @"pending":@YES, @"allow":@NO},
    @{@"url":@"https://fixture.invalid", @"main":@YES, @"type":@(WKNavigationTypeOther), @"pending":@YES, @"allow":@NO},
    @{@"url":@"file:///synthetic/never-read", @"main":@YES, @"type":@(WKNavigationTypeOther), @"pending":@YES, @"allow":@NO},
    @{@"url":@"radius://chat", @"main":@YES, @"type":@(WKNavigationTypeOther), @"pending":@YES, @"allow":@NO},
    @{@"url":@"data:text/html,fixture", @"main":@YES, @"type":@(WKNavigationTypeOther), @"pending":@YES, @"allow":@NO},
  ];
  for (NSDictionary* test in cases) {
    NuxNavigationActionFixture* action = [NuxNavigationActionFixture new];
    action.targetFrame = [NuxNavigationFrameFixture new];
    action.targetFrame.mainFrame = [test[@"main"] boolValue];
    action.navigationType = (WKNavigationType)[test[@"type"] integerValue];
    action.request = [NSURLRequest requestWithURL:[NSURL URLWithString:test[@"url"]]];
    chat.awaitingInitialNavigation = [test[@"pending"] boolValue];
    __block NSUInteger decisions = 0;
    __block WKNavigationActionPolicy policy = WKNavigationActionPolicyCancel;
    [chat webView:chat.webView decidePolicyForNavigationAction:(WKNavigationAction*)(id)action
      decisionHandler:^(WKNavigationActionPolicy value) { decisions++; policy = value; }];
    Check(decisions == 1 && (policy == WKNavigationActionPolicyAllow) == [test[@"allow"] boolValue],
      [NSString stringWithFormat:@"Passive chat navigation policy matches its host-only fixture: %@",test]);
  }
  chat.awaitingInitialNavigation = NO;
  Check(chat.window == nil && chat.activeNavigation == nil && chat.loadGeneration == 0 && !chat.terminalReady,
    @"Navigation-policy fixtures do not load a document, read files or create readiness");
}

static void TestBundledChatDocumentContract(void) {
  NSString* library = NSProcessInfo.processInfo.environment[@"RADIUS_NUX_PREVIEW_LIBRARY"];
  Require(library.length > 0, @"Chat document checks use the exact selected preview library");
  NSString* path = [[library stringByDeletingLastPathComponent]
    stringByAppendingPathComponent:@"RadiusNuxPreviewResources.bundle/Contents/Resources/ChatPreview.html"];
  NSString* html = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
  Require(html.length > 0, @"The selected release bundle contains its actual chat document");
  Check([html containsString:@"data-radius-chat-state=\"working\""] &&
    [html containsString:@"data-radius-theme=\"light\""] && [html containsString:@"data-nux-chat-state=\"loading\""] &&
    [html containsString:@"<title>RadiusChatLoading</title>"],
    @"Bundled chat starts in working/loading state and cannot claim readiness before React renders");
  Check([html containsString:@"<div id=\"nux-chat\" inert>"], @"Production chat is mounted in an inert document root");
  NSRegularExpression* cspPattern = [NSRegularExpression regularExpressionWithPattern:
    @"<meta http-equiv=\"Content-Security-Policy\" content=\"([^\"]+)\">" options:0 error:nil];
  NSTextCheckingResult* cspMatch = [cspPattern firstMatchInString:html options:0 range:NSMakeRange(0,html.length)];
  Require(cspMatch != nil, @"Bundled chat carries its own content-security policy");
  NSString* csp = [html substringWithRange:[cspMatch rangeAtIndex:1]];
  for (NSString* directive in @[@"default-src 'none'", @"connect-src 'none'", @"frame-src 'none'", @"worker-src 'none'",
    @"object-src 'none'", @"media-src 'none'", @"base-uri 'none'", @"form-action 'none'", @"img-src data:", @"font-src data:"])
    Check([[csp componentsSeparatedByString:@"; "] containsObject:directive],
      [@"Offline chat preserves CSP restriction: " stringByAppendingString:directive]);
  NSRegularExpression* hashPattern = [NSRegularExpression regularExpressionWithPattern:
    @"(?:^|; )script-src 'sha256-[A-Za-z0-9+/]{43}='(?:;|$)" options:0 error:nil];
  Check([hashPattern firstMatchInString:csp options:0 range:NSMakeRange(0,csp.length)] != nil,
    @"Only the hash-pinned inline script may execute; no remote scripts or eval permission");
  NSRegularExpression* scriptsPattern = [NSRegularExpression regularExpressionWithPattern:@"<script\\b[^>]*>.*?</script>"
    options:NSRegularExpressionDotMatchesLineSeparators error:nil];
  NSArray<NSTextCheckingResult*>* scripts = [scriptsPattern matchesInString:html options:0 range:NSMakeRange(0,html.length)];
  Require(scripts.count == 1, @"Chat bundle has one self-contained script and no dynamic script tag dependencies");
  NSString* script = [html substringWithRange:scripts.firstObject.range];
  Check([script hasPrefix:@"<script>"], @"The sole bundled chat script has no external source URL");
  NSString* themed=RadiusNuxPreviewReplaceRootAttribute(html,@"data-radius-theme=\"light\"",@"data-radius-theme=\"dark\"");
  themed=RadiusNuxPreviewReplaceRootAttribute(themed,@"<html ",@"<html data-radius-generation=\"7\" ");
  Check([themed containsString:script] && [themed containsString:csp],
    @"Theme and generation substitutions preserve embedded HTML examples and the hash-pinned script bytes");
  Check([themed containsString:@"<html data-radius-generation=\"7\" data-radius-theme=\"dark\""],
    @"Theme and generation modify only the real document root");
  RadiusSettingsNuxChatView* chat = [[RadiusSettingsNuxChatView alloc] initWithFrame:NSMakeRect(0,0,400,420)];
  for (NSNumber* result in @[@NO,@YES]) {
    chat.showsResult = result.boolValue;
    NSString* prepared = [chat preparePreviewHTML:html];
    NSString* expected = result.boolValue ? [html stringByReplacingOccurrencesOfString:@"data-radius-chat-state=\"working\""
      withString:@"data-radius-chat-state=\"result\""] : html;
    Check([prepared isEqual:expected] && [prepared containsString:script] && [prepared containsString:csp],
      @"Native working/result selection preserves the production script, CSP and loading namespace unchanged");
  }
  Check(chat.window == nil && chat.activeNavigation == nil && !chat.terminalReady,
    @"Reading and preparing the bundled document does not run React or assert visual readiness");
}

@interface NuxUnboxingColorSample : FlippedView
@end
@implementation NuxUnboxingColorSample
- (void)drawRect:(NSRect)dirtyRect {
  [NSColor.redColor setFill];
  NSRectFill(self.bounds);
  [NSColor.greenColor setFill];
  NSRectFill(NSMakeRect(8, 16, 8, 8));
}
@end

static void TestUnboxingProjection(void) {
  RadiusNuxWindowController* c = Controller(NSMakeSize(192, 128), NSAppearanceNameAqua);
  NuxUnboxingColorSample* sample = [[NuxUnboxingColorSample alloc] initWithFrame:NSMakeRect(0, 0, 64, 40)];
  [c.sceneView addSubview:sample];
  RadiusNuxUnboxingView* cover = [[RadiusNuxUnboxingView alloc] initWithFrame:c.sceneView.bounds];
  cover.blurRadius = 0;
  NSRect target = NSMakeRect(17, 29, 64, 40);
  [cover prepareTakeoverForTarget:target];
  Require([cover captureOpeningFrame:sample], @"The fullscreen capture contains the sample");
  NSBitmapImageRep* image = [[NSBitmapImageRep alloc] initWithCGImage:(__bridge CGImageRef)cover.frost.contents];
  CGFloat scale = cover.backingScale;
  NSColor* center = [[image colorAtX:(NSInteger)((17 + 12) * scale) y:(NSInteger)((29 + 20) * scale)]
    colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
  NSColor* outside = [[image colorAtX:(NSInteger)(4 * scale) y:(NSInteger)(49 * scale)]
    colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
  NSBitmapImageRep* tutorial = [[NSBitmapImageRep alloc] initWithCGImage:(__bridge CGImageRef)cover.tutorialFrostContents];
  NSColor* tutorialCenter = [[tutorial colorAtX:(NSInteger)(12 * scale) y:(NSInteger)(20 * scale)]
    colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
  Check([center isEqual:tutorialCenter] && center.greenComponent > 0.95 && center.redComponent < 0.05 &&
          outside.redComponent > 0.95 && outside.greenComponent < 0.05,
    @"The fullscreen texture keeps the sample at its target coordinates and extends untinted edge colors");
  Dispose(c);
}

static void TestStartupUnboxing(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* c = Controller(size, appearance);
  [actions removeAllObjects];
  [c renderInitialSplashScene];
  Check(!c.nuxUnboxingCover && !c.currentSceneContainer.hidden,
    @"Direct tutorial entry shows the first lesson immediately");
  RadiusSettingsOnboardingPage* directPage = CheckPage(c, @"splash");
  if (!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion)
    Check(directPage.tutorialGlass.alphaValue == 0, @"Direct tutorial entry still fades in its opening glass");

  NSRect tutorialFrame = c.panel.frame;
  CGFloat tutorialAlpha = c.panel.alphaValue;
  NSWindowLevel tutorialLevel = c.panel.level;
  NSSize tutorialStageSize = c.sceneView.bounds.size;
  NSRect fullscreenFrame = (c.panel.screen ?: NSScreen.mainScreen).frame;
  [c clearScene];
  c.configuration = @{@"showBrandedUnboxing" : @YES};
  [c renderInitialSplashScene];
  RadiusSettingsOnboardingPage* page = CheckPage(c, @"splash");
  RadiusNuxUnboxingView* cover = c.nuxUnboxingCover;
  NSView<RadiusNuxTutorialGlass>* glass = page.tutorialGlass;
  Require(glass != nil, @"Unboxing uses the glass tutorial underneath");
  Check(!glass.hidden && glass.alphaValue == 1 && [page.tutorialHeadingKeys isEqual:@[ @"⌘", @"L" ]],
    @"The unboxing captures the fully visible opening lesson and its Command-L cue");
  NSView* stage = c.currentSceneContainer;
  NSView* browser = c.nuxTutorialDemo;
  NSWindow* window = c.panel;
  NSPanel* takeover = c.nuxUnboxingTakeoverPanel;
  NSPanel* scrim = c.nuxUnboxingScrimPanel;
  NSTimer* timer = c.nuxUnboxingTimer;
  NSView* tutorialFrost = c.nuxUnboxingTutorialFrost;
  NSTimeInterval lessonStart = c.nuxTutorialElapsed;
  Require(takeover.contentView == cover && scrim && takeover != scrim &&
            !takeover.parentWindow && !scrim.parentWindow &&
            scrim.level == tutorialLevel && takeover.level > scrim.level + 1 && cover.frost.contents && timer.valid,
    @"Startup uses independent panels for the blurred opening frame and the desktop dimmer");
  Check(RadiusNuxPreviewOutputVolume && fabs(c.nuxUnboxingSound.duration - 8.85) < 0.01 &&
          !c.nuxUnboxingSoundEnabled && !c.nuxUnboxingSound.playing,
    @"The packaged cue loads and starts muted");
  Check(takeover.ignoresMouseEvents, @"The takeover remains click-through");
  NSPanel* controls = c.nuxUnboxingControlsPanel;
  RadiusSettingsActionButton* sound = c.nuxUnboxingSoundButton;
  RadiusSettingsActionButton* skip = nil;
  for (NSView* subview in controls.contentView.subviews) {
    if ([subview.identifier isEqual:@"nux-skip-unboxing"]) skip = (id)subview;
  }
  Check(skip.glassPill && sound.glassPill && RadiusSettingsControlBackdrop(skip) && RadiusSettingsControlBackdrop(sound) &&
          [skip.title isEqual:@"Skip unboxing"] && [sound.title isEqual:@"Unmute"] && sound.enabled &&
          NSMaxX(skip.frame) < NSMinX(sound.frame) && fabs(NSMaxX(fullscreenFrame) - NSMaxX(controls.frame) - 24) < 0.1 &&
          fabs(NSMinY(controls.frame) - NSMinY(fullscreenFrame) - 24) < 0.1 &&
          controls.level > takeover.level && !controls.ignoresMouseEvents,
    @"Two glass controls occupy a small interactive panel at the bottom right of the fullscreen takeover");
  [sound performClick:nil];
  Check(c.nuxUnboxingSoundEnabled && [sound.title isEqual:@"Mute"] && !c.nuxUnboxingSound.playing,
    @"Unmute opts in while waiting for a visible host");
  [sound performClick:nil];
  Check(!c.nuxUnboxingSoundEnabled && [sound.title isEqual:@"Unmute"],
    @"Mute switches off the soundtrack and restores the button label");
  c.nuxUnboxingOutputVolume = {};
  [c observeNuxUnboxingOutputVolume:{7, 0.70f}];
  [c observeNuxUnboxingOutputVolume:{7, 0.70f}];
  [c observeNuxUnboxingOutputVolume:{7, 0.60f}];
  Check(!c.nuxUnboxingSoundEnabled, @"Existing, unchanged or lower volume does not opt in");
  [c observeNuxUnboxingOutputVolume:{10, 0.90f}];
  Check(!c.nuxUnboxingSoundEnabled, @"Switching to a louder output does not opt in");
  Check(stage.hidden && [cover.subviews isEqual:@[ cover.headline ]] &&
          [cover.headline.stringValue isEqual:@"Welcome to Radius"] &&
          [cover.window isEqual:takeover],
    @"The fullscreen layer shows the text-only welcome");
  Check(NSEqualRects(takeover.frame, fullscreenFrame) && NSEqualRects(scrim.frame, fullscreenFrame) &&
          NSEqualRects(window.frame, tutorialFrame) &&
          NSEqualSizes(stage.frame.size, tutorialStageSize),
    @"The fullscreen visual layer covers the display around a fixed-size tutorial window");
  Check(!takeover.visible && !scrim.visible && window.alphaValue == 0 && cover.alphaValue == 0,
    @"The fullscreen layer starts transparent and keeps both panels hidden until presentation");
  Check(tutorialFrost.window == window && tutorialFrost.superview == c.sceneView &&
          tutorialFrost.layer.contents == cover.tutorialFrostContents && NSEqualRects(tutorialFrost.frame, stage.frame),
    @"The frosted tutorial uses its own window's native corner clipping");
  if (!cover.reduceMotion) {
    Check(cover.openingBlurFrames.count == 3 && cover.frost.contents != cover.finalTakeoverImage,
      @"The intro begins with the least blurred frame");
    [c presentNuxUnboxingAtTime:RadiusNuxUnboxingOpeningBlurDuration * 0.4];
    Check(cover.alphaValue > 0 && cover.alphaValue < 1 &&
            cover.openingBlurBlend.opacity > 0 && cover.openingBlurBlend.opacity < 1 &&
            cover.openingBlurBlend.contents != cover.frost.contents,
      @"The opening fades in as the blur builds between two different frames");
  }
  [timer fire];
  [c.nuxTutorialPlaybackTimer fire];
  Check(c.nuxUnboxingElapsed == 0 && c.nuxTutorialElapsed == lessonStart,
    @"A hidden host consumes neither welcome nor tutorial time");
  Check([c updateWithData:@{@"phase" : @"splash"}] && c.nuxUnboxingTimer == timer,
    @"Repeated startup data keeps the current unboxing");
  [c presentNuxUnboxingAtTime:RadiusNuxIntroBeatDuration + 0.3];
  Check([cover.headline.stringValue isEqual:@"the super app for work"], @"The second line is lower case");
  NSTimeInterval revealStart = RadiusNuxUnboxingRevealStart();
  NSTimeInterval revealDuration = cover.reduceMotion ? 0 : RadiusNuxUnboxingRevealDuration;
  NSTimeInterval handoffDuration = cover.reduceMotion ? RadiusInteractionDuration : RadiusNuxLaunchOverlayHandoffDuration;
  NSTimeInterval headlineEnd = RadiusNuxUnboxingHeadlineEnd();
  NSTimeInterval headlineFade = cover.reduceMotion ? RadiusInteractionDuration : RadiusNuxIntroPixelateOutDuration;
  [c presentNuxUnboxingAtTime:headlineEnd - headlineFade / 2];
  Check(!cover.headline.hidden && cover.headline.alphaValue > 0 && cover.headline.alphaValue < 1 &&
          [cover.headline.stringValue isEqual:@"All of your work, finally in one place"],
    @"The last line fades during its outgoing beat");
  [c presentNuxUnboxingAtTime:headlineEnd];
  Check(cover.headline.hidden && cover.headline.alphaValue == 0 && stage.hidden &&
          window.alphaValue == 0 && cover.frost.opacity == 1 && revealStart - headlineEnd >= 0.079,
    @"The last line is completely gone before either the desktop or the tutorial window begins to reveal");
  // A delayed display tick can jump directly from the visible line into the reveal.
  [c presentNuxUnboxingAtTime:headlineEnd - headlineFade / 2];
  [c presentNuxUnboxingAtTime:revealStart];
  Check(cover.headline.hidden && tutorialFrost.alphaValue == 1,
    @"Reveal hides the last headline even when the timer misses the end of the fade");
  id initialImage = cover.frost.contents;
  id tutorialImage = tutorialFrost.layer.contents;
  NSRect initialFrostFrame = cover.frost.frame;
  NSRect initialTutorialFrame = tutorialFrost.frame;
  Check(cover.alphaValue == 1 && cover.frost.contents == cover.finalTakeoverImage && !cover.openingBlurBlend.contents,
    @"The blur settles before the exterior fade");
  if (!cover.reduceMotion) {
    [c presentNuxUnboxingAtTime:revealStart + revealDuration / 2];
    Check(stage.hidden && window.alphaValue == tutorialAlpha && tutorialFrost.alphaValue == 1 &&
            fabs(cover.frost.opacity - 0.5) < 0.01 &&
            fabs(scrim.alphaValue - RadiusNuxLaunchOverlayScrimOpacity / 2) < 0.01 &&
            cover.frost.contents == initialImage && tutorialFrost.layer.contents == tutorialImage &&
            NSEqualRects(cover.frost.frame, initialFrostFrame) &&
            NSEqualRects(tutorialFrost.frame, initialTutorialFrame) &&
            NSEqualRects(window.frame, tutorialFrame),
      @"The surroundings fade as the exact-size shot stays opaque in the native rounded window");
  }
  [c presentNuxUnboxingAtTime:revealStart + revealDuration + handoffDuration / 2];
  Check(!stage.hidden && window.alphaValue == tutorialAlpha && scrim.alphaValue == 0 &&
          cover.headline.hidden && cover.frost.opacity == 0 && tutorialFrost.alphaValue > 0 && tutorialFrost.alphaValue < 1 &&
          c.nuxTutorialElapsed == lessonStart && glass.alphaValue == 1 && !glass.hidden &&
          NSEqualRects(tutorialFrost.frame, stage.frame),
    @"The frozen frame clears onto the same fully visible opening lesson");
  [c presentNuxUnboxingAtTime:revealStart + revealDuration + handoffDuration + 0.001];
  Check(!takeover.visible && !scrim.visible && !timer.valid && !c.nuxUnboxingCover && !stage.hidden &&
          c.panel == window && c.currentSceneContainer == stage && c.nuxTutorialDemo == browser &&
          page.tutorialGlass == glass && glass.alphaValue == 1 && c.nuxTutorialPlaybackTimer.valid &&
          NSEqualRects(window.frame, tutorialFrame) && window.level == tutorialLevel &&
          !tutorialFrost.superview && !c.nuxUnboxingTutorialFrost && NSEqualRects(stage.frame, c.sceneView.bounds),
    @"Handoff keeps the live lesson, browser view, playback timer, and window");

  Check(!c.nuxUnboxingSound && !c.nuxUnboxingControlsPanel && !controls.visible,
    @"Muted playback releases its sound and both controls at handoff");

  [c clearScene];
  [c renderInitialSplashScene];
  controls = c.nuxUnboxingControlsPanel;
  timer = c.nuxUnboxingTimer;
  skip = nil;
  for (NSView* subview in controls.contentView.subviews) {
    if ([subview.identifier isEqual:@"nux-skip-unboxing"]) skip = (id)subview;
  }
  Check(skip != nil, @"Replay reinstalls the skip action");
  [c.nuxUnboxingSoundButton performClick:nil];
  [skip performClick:nil];
  RadiusSettingsOnboardingPage* skippedPage = (id)c.currentSceneContainer.subviews.firstObject;
  Check([c.phase isEqual:@"splash"] && !c.nuxUnboxingCover && !c.nuxUnboxingControlsPanel &&
          !c.nuxUnboxingSound && !timer.valid && !c.currentSceneContainer.hidden &&
          skippedPage.tutorialGlass.alphaValue == 1 && c.nuxTutorialPlaybackTimer.valid,
    @"Skip stops the takeover and soundtrack and opens the mounted tutorial at its first frame");

  [c clearScene];
  [c renderInitialSplashScene];
  timer = c.nuxUnboxingTimer;
  takeover = c.nuxUnboxingTakeoverPanel;
  scrim = c.nuxUnboxingScrimPanel;
  Check(!c.nuxUnboxingSoundEnabled, @"Each replay starts muted");
  c.nuxUnboxingOutputVolume = {7, 0};
  [c observeNuxUnboxingOutputVolume:{7, 0.10f}];
  Check(c.nuxUnboxingSoundEnabled && !c.nuxUnboxingSound.playing && [c.nuxUnboxingSoundButton.title isEqual:@"Mute"],
    @"Raising the same output from zero opts in and updates the pill, with playback waiting for a visible host");
  c.nuxUnboxingElapsed = revealStart + revealDuration + handoffDuration + 0.001;
  [c presentNuxUnboxingAtTime:c.nuxUnboxingElapsed];
  Check(!c.nuxUnboxingCover && timer.valid && c.nuxUnboxingSound && c.nuxUnboxingSoundEnabled &&
          fabs([c nuxUnboxingSoundTime] - 5.831) < 0.01,
    @"Opted-in sound follows the invisible tail while the tutorial plays normally");
  [c stopNuxUnboxing];
  Check(!timer.valid && !c.nuxUnboxingSound,
    @"Stopping during the sound tail releases its timer and sound");

  [c clearScene];
  [c renderInitialSplashScene];
  timer = c.nuxUnboxingTimer;
  takeover = c.nuxUnboxingTakeoverPanel;
  scrim = c.nuxUnboxingScrimPanel;
  c.nuxUnboxingOutputVolume = {7, 0.30f};
  [c observeNuxUnboxingOutputVolume:{7, 0.40f}];
  Check(c.nuxUnboxingSoundEnabled, @"Raising a nonzero output also opts in");
  [c updateWithData:@{@"phase" : @"auth"}];
  Check(!timer.valid && !takeover.visible && !scrim.visible && !c.nuxUnboxingCover && [c.phase isEqual:@"auth"] &&
          NSEqualRects(window.frame, tutorialFrame) && window.alphaValue == tutorialAlpha,
    @"Sign-in cancels the reveal, dismisses both panels, and restores the unchanged tutorial window");
  Check(!c.nuxUnboxingSound && !c.nuxUnboxingSoundEnabled,
    @"Leaving the unboxing also clears its sound and opt-in");
  Dispose(c);
}

static void TestIntroduction(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* c = Controller(size, appearance);
  [actions removeAllObjects];
  [c renderSplashScene]; RadiusSettingsOnboardingPage* page = CheckPage(c, @"splash");
  CheckTutorialBrowserLayout(page);
  Check(page.brandLabel.hidden&&page.tutorialKeys.hidesCaption&&[page.titleLabel.stringValue isEqual:@"Start with ⌘L"],
    @"The opening teaches Command-L with one instruction hierarchy and no redundant brand or bottom caption");
  [c.nuxTutorialDemo applyPlaybackFrame:RadiusNuxCommandPaletteIntroFrame(1,NO)];
  Check(![[c.nuxTutorialDemo.prototypeView valueForKey:@"nativePickerView"]isHidden],@"The command palette is actually demonstrated before the first space or split lesson");
  Check(!page.primaryButton && !page.secondaryButton && !page.tutorialSpeedButton && c.nuxTutorialPlaybackTimer.valid,
    @"The opening autoplays with no playback controls");
  Check(!c.navigationBackButton && ![c shouldShowBottomNavigation], @"The opening hides chapter navigation");
  [c continueFromIntro:nil];
  NSUInteger sectionCount = 1;
  NSInteger tutorialCount=0;
  for (NSInteger beat = 0; beat < 13; beat++) {
    page = CheckPage(c, @"intro");
    Check(c.nuxTutorialStep == beat, @"Each playback advance moves exactly one tutorial beat");
    NSArray* demos = ViewsOfClass(page, RadiusSettingsNuxBrowserDemo.class);
    Require(demos.count == 1, @"Tutorial embeds one existing Radius browser prototype");
    RadiusSettingsNuxBrowserDemo* demonstration=demos.firstObject;
    NSDictionary* result=RadiusNuxTutorialFrame(beat,RadiusNuxTutorialHold(beat),YES);
    [demonstration applyPlaybackFrame:result];
    Check(demonstration.beat == [result[@"visualBeat"]integerValue], @"Browser reaches the demonstrated action's result");
    Check([(RadiusSettingsNuxBrowserDemo*)demos.firstObject showsSampleContent], @"Tutorial may show local sample content inside the existing browser prototype");
    CheckTutorialBrowserLayout(page);
    CheckAgentChatPane((RadiusSettingsNuxBrowserDemo*)demos.firstObject);
    BOOL glassStarts = beat == 0 || beat == 1 || beat == 2 || beat == 5 || beat == 7 || beat == 12;
    Check(page.tutorialGlass.hidden != glassStarts, @"Glass only appears between sections");
    if (glassStarts) sectionCount++;
    if(beat==2) {
      NSArray* choosers=ViewsOfClass(demos.firstObject,RadiusNuxFolderChooser.class);
      Require(choosers.count==1,@"Folder tutorial contains one native UI recreation");
      RadiusNuxFolderChooser* chooser=choosers.firstObject;NSRect bounds=chooser.superview.bounds;
      Check(NSContainsRect(bounds,chooser.frame)&&NSWidth(chooser.frame)==RadiusNuxFolderChooserWidth,
        @"Readable chooser fits the browser at both window sizes");
      Check(fabs(NSMidX(chooser.frame)-NSMidX(bounds))<0.01&&fabs(NSMidY(chooser.frame)-NSMidY(bounds))<0.01,
        @"Folder chooser remains centered");
      Check(!chooser.acceptsFirstResponder&&[chooser hitTest:NSZeroPoint]==nil,@"Preview cannot open a real file dialog or take focus");
      NSMutableSet* labels=[NSMutableSet set];
      for(NSTextField* label in ViewsOfClass(chooser,NSTextField.class)){
        [labels addObject:label.stringValue];
        Check(label.font.pointSize>=13,@"Chooser text is native-size, at least 13 points");
        Check(NSContainsRect(NSInsetRect(label.superview.bounds,-1,-1),label.frame),@"Chooser label stays inside its container");
      }
      for(NSString* expected in @[@"Projects",@"radius",@"Search",@"Today",@"Size",@"Kind",@"Date Added",@"src",@"README.md",@"New Folder",@"Cancel",@"Open"])
        Check([labels containsObject:expected],@"Chooser preserves the reference's controls and columns");
      NSMutableDictionary* controls=[NSMutableDictionary dictionary];
      for(RadiusNuxFolderControl* control in ViewsOfClass(chooser,RadiusNuxFolderControl.class)){
        if(control.identifier)controls[control.identifier]=control;
        Check([control.nativeCell isKindOfClass:NSButtonCell.class]&&control.nativeCell.bordered&&control.nativeCell.focusRingType==NSFocusRingTypeNone,
          @"Folder controls use AppKit bezels without an interactive focus ring");
        Check(NSHeight(control.frame)==28&&NSContainsRect(chooser.bounds,control.frame),@"All chooser bezels have the same height and fit the narrower panel");
        Check(!control.acceptsFirstResponder&&[control hitTest:NSZeroPoint]==nil,@"Illustrative buttons remain passive");
        for(NSTextField* label in ViewsOfClass(control,NSTextField.class))
          Check(fabs(NSMidY(label.frame)-NSMidY(control.bounds))<=0.5,@"Button labels use measured, vertically centered baselines");
      }
      NSView* cancel=controls[@"Cancel"],*open=controls[@"Open"],*newFolder=controls[@"New Folder"];
      Check(cancel&&open&&newFolder&&NSEqualSizes(cancel.frame.size,open.frame.size)&&
        NSMinY(cancel.frame)==NSMinY(open.frame)&&NSMinY(cancel.frame)==NSMinY(newFolder.frame)&&
        NSMinX(open.frame)-NSMaxX(cancel.frame)==8,@"Footer buttons share dimensions, baseline, and an eight-point gap");
      NSView* location=controls[@"Projects"],*viewMode=controls[@"square.grid.3x3"];
      Check(((RadiusNuxFolderControl*)location).toolbar&&((RadiusNuxFolderControl*)viewMode).toolbar&&!((RadiusNuxFolderControl*)open).toolbar,
        @"Location and toolbar retain their roles separately from footer controls");
      for(NSTextField* label in ViewsOfClass(location,NSTextField.class))
        Check(NSMinX(label.frame)>=32&&NSMaxX(label.frame)<=NSWidth(location.bounds)-26,
          @"Location title reserves distinct space for its folder icon and chevrons");
      NSView* selected=nil;
      for(NSView* child in chooser.subviews)if([child.identifier isEqual:@"nux-selected-project-folder"])selected=child;
      Check(selected&&NSHeight(selected.frame)==RadiusNuxFolderRowHeight,@"Selected row uses the same compact native row height as the stripes");
      for(NSTextField* label in ViewsOfClass(chooser,NSTextField.class)){
        if([label.stringValue isEqual:@"87 bytes"]||[label.stringValue isEqual:@"--"])
          Check(label.alignment==NSTextAlignmentRight,@"File sizes align to the trailing edge like the reference picker");
        if([label.stringValue isEqual:@"Projects"])
          Check(label.alignment==NSTextAlignmentLeft,@"Current folder title sits immediately after its icon");
      }
      Check(NSMinX([controls[@"list.bullet"]frame])<NSMinX(viewMode.frame),@"Toolbar has list view before the grouping control");
      Check(NSMinX(location.frame)>NSMaxX(viewMode.frame)+16&&NSMaxX(location.frame)<NSWidth(chooser.bounds)-164,
        @"Centered location control clears both toolbar controls and search");
      NSMutableSet* symbols=[NSMutableSet set];
      for(NSImageView* icon in ViewsOfClass(chooser,NSImageView.class))if(icon.identifier){
        [symbols addObject:icon.identifier];Check(icon.image!=nil,@"Every toolbar symbol resolves to an actual image");
      }
      for(NSString* name in @[@"chevron.left",@"chevron.right",@"square.grid.3x3",@"list.bullet",@"chevron.down",@"chevron.up.chevron.down",@"magnifyingglass"])
        Check([symbols containsObject:name],@"Toolbar uses precise symbols instead of text glyph approximations");
      NSString* output=NSProcessInfo.processInfo.environment[@"RADIUS_NUX_FOLDER_PREVIEW"];
      if(output.length){
        [page layoutSubtreeIfNeeded];
        NSBitmapImageRep* bitmap=[page bitmapImageRepForCachingDisplayInRect:page.bounds];[page cacheDisplayInRect:page.bounds toBitmapImageRep:bitmap];
        NSString* file=[NSString stringWithFormat:@"folder-chooser-%@-%.0f.png",[appearance isEqual:NSAppearanceNameAqua]?@"light":@"dark",size.width];
        Check([[bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}]writeToFile:[output stringByAppendingPathComponent:file] atomically:YES],@"Native chooser preview rendered");
      }
    }
    {
      NSView* prototype = [(RadiusSettingsNuxBrowserDemo*)demos.firstObject prototypeView];
      Require([prototype respondsToSelector:NSSelectorFromString(@"nativePickerView")], @"Tutorial bridge exposes the actual app picker for verification");
      NSView* picker = [prototype valueForKey:@"nativePickerView"];
      Check([NSStringFromClass(picker.class) containsString:@"RadiusNativeOmniboxEditorView"],
        @"Tutorial reuses the production picker component");
      if(beat==2||beat==7){
        [demonstration applyPlaybackFrame:RadiusNuxTutorialFrame(beat,1.55,NO)];
        Check(!picker.hidden,@"The real picker is visible while demonstrating keyboard input");
        [demonstration applyPlaybackFrame:result];
      }
      Check(picker.hidden==(beat!=1&&beat!=7),@"Actions remain open only while the next action is being revealed");
    }
    Check(!page.primaryButton && !page.secondaryButton && !page.tutorialSpeedButton && !c.navigationBackButton,
      @"The autoplay stage has no progress or playback controls");
    Check(c.nuxTutorialPlaybackTimer.valid,@"Each beat schedules automatic progression");
    NoAction(@"Tutorial rendering and selection cannot authenticate, connect, or import");
    [c advanceNuxTutorial:nil];
    tutorialCount++;
    if (SemanticActions().count) break;
  }
  Check(tutorialCount == 13 && sectionCount == 7,
    @"Thirteen demonstration beats build seven lessons after the Command-L introduction");
  ExpectAction(@{@"type":@"start-auth"}, @"Only completion of the final beat requests account setup");
  c.nuxTutorialStep=0;[c renderIntroScene];page=CheckPage(c,@"intro");
  NSSize originalPageSize=page.frame.size;
  RadiusSettingsNuxBrowserDemo* retainedBrowser=(RadiusSettingsNuxBrowserDemo*)ViewsOfClass(page,RadiusSettingsNuxBrowserDemo.class).firstObject;
  for(NSValue* resized in @[[NSValue valueWithSize:NSMakeSize(960,680)],
    [NSValue valueWithSize:NSMakeSize(1180,860)],
    [NSValue valueWithSize:originalPageSize]]) {
    [page setFrameSize:resized.sizeValue];[page layoutSubtreeIfNeeded];
    CheckTutorialBrowserLayout(page);
    Check(ViewsOfClass(page,RadiusSettingsNuxBrowserDemo.class).firstObject==retainedBrowser,
      @"Resizing the tutorial reflows the existing browser instead of replacing it");
  }
  NoAction(@"Tutorial resize never launches commands, auth or import");
  c.nuxTutorialStep = 0; [c renderIntroScene]; [c navigateForward:nil];
  [c navigateBackward:nil];
  Check([c.phase isEqual:@"intro"] && c.nuxTutorialStep == 0, @"Generic navigation leaves the autoplay beat in place");
  NoAction(@"Generic navigation cannot request authentication");
  [actions removeAllObjects]; c.nuxTutorialStep = 2; [c renderIntroScene];
  page = CheckPage(c, @"intro");
  [c skipNuxTutorial:nil];
  [c skipNuxTutorial:nil];
  ExpectAction(@{@"type":@"start-auth"}, @"Skip tutorial requests account setup without simulating auth success");
  Check(c.nuxTutorialPlaybackTimer == nil, @"Skip cancels automatic playback immediately");
  [c clearScene]; [actions removeAllObjects]; [c renderWelcomeScene];
  page = CheckPage(c, @"subscription");
  for (NSTextField* label in ViewsOfClass(page, NSTextField.class))
    Check(![label.stringValue containsString:@"Your account is ready"] &&
      ![label.stringValue containsString:@"Next, connect your agent"], @"Legacy welcome routing never restores the removed account-ready page");
  NoAction(@"Legacy welcome renders agent selection directly without connecting, importing or callback recursion");
  NSView* agentScene = c.currentSceneContainer;
  [c renderWelcomeScene];
  Check(c.currentSceneContainer == agentScene && [c.phase isEqual:@"subscription"],
    @"Repeated legacy welcome routing preserves the active agent scene");
  NoAction(@"Repeated welcome routing remains render-only");
  [c clearScene]; [c renderPostcardScene];
  ExpectAction(@{@"type":@"start-import"}, @"The removed import explainer entrypoint requests the browser chooser directly");
  Check(ViewsOfClass(c.currentSceneContainer, RadiusSettingsOnboardingPage.class).count == 0,
    @"Legacy postcard entrypoint never recreates the removed explainer page");
  [c clearScene]; [actions removeAllObjects]; [c renderImportLoadingScene];
  CheckPage(c, @"import");
  NoAction(@"Import loading renders synthetic progress without starting discovery itself");
  Check(ViewsOfClass(c.currentSceneContainer, NSProgressIndicator.class).count == 0, @"Discovery has no visible loading indicator");
  for (NSTextField* label in ViewsOfClass(c.currentSceneContainer, NSTextField.class))
    Check(![label.stringValue containsString:@"Looking for browser profiles"], @"The launch-time discovery placeholder is not presented");
  Dispose(c);
}

static void TestSpaceSetupContinuity(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* c=Controller(size,appearance);
  [c sceneContainerForPhase:@"import" animated:NO direction:0 resetTimers:YES];
  FlippedView* importHost=[[FlippedView alloc]initWithFrame:c.currentSceneContainer.bounds];
  [c.currentSceneContainer addSubview:importHost];c.embeddedImportContentView=importHost;
  NuxImportCompletionProbe* helper=[NuxImportCompletionProbe new];helper.embeddedInNux=YES;helper.reviewPreparedImport=YES;
  helper.sourceContent=importHost;
  NSArray* sourceSpaces=@[@{@"id":@"source-one",@"name":@"Personal"},@{@"id":@"source-two",@"name":@"Work"}];
  [helper installNuxSourceInView:importHost browserCards:@[@{@"browser":@"chrome",@"browserName":@"Chrome",@"profileCount":@2,@"profiles":sourceSpaces,@"importItems":@[]}] warnings:@[] targetAppName:@"Radius"];
  [helper installProfileSelectionOverlayInView:importHost targetAppName:@"Radius"];
  [helper.browserCardButtons[@"chrome"]performClick:nil];[helper renderNuxProfileSelection:@"chrome"];
  RadiusSettingsOnboardingPage* page=(id)helper.profileSelectionOverlay;
  RadiusNuxSpaceSetupContent* stage=(id)helper.nuxSpacesPreview.superview;
  NSView* preview=stage.preview;NSView* nativePreview=stage.preview.prototypeView;
  NSArray* rows=stage.listScroll.documentView.subviews.copy;
  NSRect browserFrame=[preview convertRect:preview.bounds toView:c.sceneView];
  [c retainSpaceSelectionPage:page content:stage];
  [c dismissImportContentAnimated:YES closeWindow:NO];
  Check(page.superview!=nil&&page.alphaValue==1&&stage.preview==preview,@"Confirmed selection stays visible while waiting for the committed workspace");
  for(NSButton* row in rows)Check(!row.enabled&&row.target==nil,@"Released import helper cannot receive another row action during handoff");
  helper=nil;
  NSDictionary* workspace=@{@"selectedSpaceID":@"destination-one",@"spaces":@[
    @{@"id":@"destination-one",@"name":@"Personal",@"selected":@YES,@"colorHex":@"#123456"},
    @{@"id":@"destination-two",@"name":@"Work",@"selected":@YES,@"colorHex":@"#445566"}]};
  [c mergeConfigurationWithData:@{@"nuxWorkspace":workspace}];[actions removeAllObjects];
  [c renderSettingsAppearanceScene];
  Check(c.nuxSpaceSetupPage==page&&c.nuxSpaceSetupContent==stage&&c.nuxColorDemo==preview&&c.nuxColorDemo.prototypeView==nativePreview,
    @"Selection and customization retain the exact page, stage, browser wrapper and native sidebar objects");
  NSRect movedFrame=[preview convertRect:preview.bounds toView:c.sceneView];
  Check(NSEqualSizes(browserFrame.size,movedFrame.size)&&NSMinX(movedFrame)<NSMinX(browserFrame)&&NSMinY(movedFrame)==NSMinY(browserFrame),@"The same browser moves left without resizing or vertical movement");
  Check(stage.listScroll.hidden&&stage.listScroll.documentView.subviews.count==0,@"The separate space selector disappears during customization");
  Check(![c.currentSceneContainer.layer animationForKey:@"nux-scene-opacity-in"]&&![page.layer animationForKey:@"nux-scene-opacity-in"],@"Shared page avoids the full-scene fade through blank content");
  [(NSButton*)[c.nuxColorDemo.prototypeView accessibilityChildren].lastObject performClick:nil];
  Check([c.nuxColorDemo.workspace[@"selectedSpaceID"]isEqual:@"destination-two"],@"Browser footer switches the customized Space after the list disappears");
  Check(NSContainsRect(stage.bounds,stage.editorGroup.frame)&&NSContainsRect(stage.bounds,stage.preview.frame),@"Editor and preview stay inside the shared stage");
  Check(NSMinX(stage.editorGroup.frame)>NSMaxX(stage.preview.frame),@"The color picker sits to the right without overlapping the browser");
  CAAnimation* fade=[stage.editorGroup.layer animationForKey:@"nux-space-editor-in"];
  if(fade)Check(fabs(fade.duration-RadiusInteractionDuration)<0.001,@"Customization reveal uses shared 80 ms timing");
  CAAnimation* slide=[stage.preview.layer animationForKey:@"nux-space-browser-left"];
  if(!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion)
    Check(slide&&fabs(slide.duration-RadiusInteractionDuration)<0.001,@"Browser slides left with shared 80 ms timing");
  [stage showCustomizationAnimated:NO];
  Check(![stage.editorGroup.layer animationForKey:@"nux-space-editor-in"],@"Immediate/reduced-motion handoff cancels remaining motion");
  Check(![stage.preview.layer animationForKey:@"nux-space-browser-left"],@"Immediate handoff clears browser motion too");
  NoAction(@"Transition and Space switching never emit an import or persistence action");
  [c renderSettingsDefaultBrowserScene];
  Check(c.nuxSpaceSetupPage==nil&&c.nuxSpaceSetupContent==nil,@"Leaving customization clears retained transition ownership");
  Dispose(c);
}

static void TestSharedPickerControls(void) {
  RadiusSettingsColorEditor* app=[[RadiusSettingsColorEditor alloc]initWithFrame:NSZeroRect];
  RadiusSettingsNuxColorEditorHost* nux=[[RadiusSettingsNuxColorEditorHost alloc]initWithFrame:NSMakeRect(0,0,288,334)];
  Require(nux.editor.class==app.class,@"Onboarding embeds the same concrete Settings editor as the in-app picker");
  Check(nux.editor.grainSlider.class==app.grainSlider.class&&nux.editor.glassSlider.class==app.glassSlider.class,
    @"Both pickers own the exact shared texture controls");
  Check(nux.editor.addButton.class==RadiusSettingsColorPointButton.class&&nux.editor.addButton.superview==nux.editor.colorActions,
    @"NUX reuses the app's color-points footer and buttons");
  Check(nux.editor.colorActions.superview.layer.masksToBounds,@"The shared footer stays clipped to the field plate");
  for(NSNumber* scaleValue in @[@1,@2])for(NSNumber* amountValue in @[@0,@0.25,@0.5,@1]){
    NSMutableArray<NSData*>* images=[NSMutableArray array];
    for(RadiusSettingsTextureSlider* slider in @[app.grainSlider,nux.editor.grainSlider]){
      CGFloat scale=scaleValue.doubleValue;slider.doubleValue=amountValue.doubleValue;
      NSBitmapImageRep* bitmap=[[NSBitmapImageRep alloc]initWithBitmapDataPlanes:nil pixelsWide:264*scale pixelsHigh:30*scale
        bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
      memset(bitmap.bitmapData,0,bitmap.bytesPerRow*bitmap.pixelsHigh);
      [NSGraphicsContext saveGraphicsState];
      NSGraphicsContext.currentContext=[NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
      CGContextScaleCTM(NSGraphicsContext.currentContext.CGContext,scale,scale);
      [NSColor.controlBackgroundColor setFill];NSRectFill(slider.bounds);
      [slider drawRect:slider.bounds];
      [NSGraphicsContext restoreGraphicsState];
      [images addObject:[NSData dataWithBytes:bitmap.bitmapData length:bitmap.bytesPerRow*bitmap.pixelsHigh]];
    }
    Check([images[0]isEqual:images[1]],@"App and onboarding grain controls render pixel-identically at 1x/2x");
  }
}


static void TestAppearance(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* c = Controller(size, appearance);
  [c mergeConfigurationWithData:@{@"nuxColor":@"#7DAFEF", @"passwordSetup":PasswordFixture(@"later", NO, NO)}];
  [actions removeAllObjects]; [c renderSettingsAppearanceScene];
  RadiusSettingsOnboardingPage* page = CheckPage(c, @"appearance");
  Require(c.nuxColorField != nil && c.nuxColorDemo != nil, @"Make it yours uses the Settings color editor and browser preview");
  NSArray* editors = ViewsOfClass(page, RadiusSettingsColorEditor.class);
  Require(editors.count == 1, @"Appearance embeds exactly the full production Settings color editor");
  RadiusSettingsColorEditor* editor = editors.firstObject;
  Check(NSWidth(c.nuxSpaceSetupContent.editorGroup.frame)==288&&NSHeight(c.nuxSpaceSetupContent.editorGroup.frame)==334,
    @"Onboarding uses the shared editor's intrinsic dimensions without empty right/bottom padding");
  Check(editor.field == c.nuxColorField && editor.onLookCommit == nil,
    @"The real editor field previews a draft; its ordinary commit hook cannot persist from NUX");
  Check(editor.colorsAndTextureOnly && !editor.colorsOnly && editor.addButton != nil && editor.removeButton != nil && editor.palette != nil,
    @"NUX uses the existing app editor's colors and material controls");
  Check(!editor.glassSlider.hidden && !editor.grainSlider.hidden && editor.appearancePicker.hidden && editor.footer == nil,
    @"NUX exposes glass and grain without adding unrelated appearance or layout choices");
  for(RadiusSettingsTextureSlider* slider in @[editor.glassSlider,editor.grainSlider]){
    Check(NSContainsRect(editor.bounds,slider.frame),@"Material sliders fit inside the editor");
    Check(slider.valueLabel!=nil&&[slider.valueLabel hitTest:NSZeroPoint]==nil,@"Nightly value bubbles are present and click-through");
  }
  editor.glassSlider.doubleValue=0.65;editor.glassSlider.glass=NO;
  CGFloat selected=editor.glassSlider.doubleValue*editor.glassSlider.trackWidth;
  Check([editor.glassSlider waveOffsetAtX:selected+1]==0&&fabs([editor.glassSlider waveOffsetAtX:10]-sin(10/7.5)*4.5)<0.001,
    @"Nightly glass track reveals a stationary wave only before the thumb");
  [editor.glassSlider updateValueLabel];editor.glassSlider.hovered=YES;[editor.glassSlider updateValueLabel];
  Check(!editor.glassSlider.valueLabel.hidden&&[editor.glassSlider.valueLabel.stringValue isEqual:@"Transparency 65%"],
    @"Hover shows the loaded material value");
  editor.glassSlider.hovered=NO;[editor.glassSlider updateValueLabel];
  Check(editor.glassSlider.valueLabel.hidden,@"Value bubble clears on exit without focus");
  [editor configureLook:RadiusDefaultLook(@"#7DAFEF")];
  Check(editor.field.tabExitsAfterLastPoint, @"Tab leaves the real color field after the last point instead of trapping keyboard focus");
  Check([c.nuxColorDemo isKindOfClass:RadiusNuxImportWorkspacePreview.class], @"Color preview shares the metadata-only import component");
  Check([[c.nuxColorDemo.prototypeView valueForKey:@"usingIncomingWorkspace"]boolValue]&&
    ![[c.nuxColorDemo.prototypeView valueForKey:@"hasTutorialFixture"]boolValue],@"Appearance never falls back to tutorial workspace data");
  Check(ViewsOfClass(page, RadiusSettingsColorField.class).count == 1, @"Appearance has one color selector, not a sidebar-orientation chooser");
  NoAction(@"Appearance rendering does not save a color or invoke a provider");
  NSArray* swatches = ViewsOfClass(editor, RadiusSettingsLookSwatch.class);
  Require(swatches.count > 0, @"The real Settings palette supplies its own circle swatches");
  RadiusSettingsLookSwatch* swatch = swatches.firstObject;
  NSString* selectedHex = RadiusLookHex(swatch.colors.firstObject);
  [swatch performClick:nil];
  Check([c.nuxAccentHex isEqual:selectedHex], @"The editor's real swatch action updates the draft");
  Check([RadiusLookHex(c.nuxColorDemo.accentColor) isEqual:selectedHex], @"Preview reflects the draft color");
  [editor.addButton performClick:nil];
  Check(editor.field.colors.count == 2, @"The production Add color action edits the NUX draft");
  [editor.grainSlider accessibilityPerformIncrement];
  [editor.glassSlider accessibilityPerformDecrement];
  Check([[c.configuration[@"nuxLook"] objectForKey:@"grain"] isEqual:[editor lookValue][@"grain"]]&&
    [c.nuxColorDemo.spaceLook isEqual:[editor lookValue]],@"Material changes immediately update the draft and actual browser preview");
  NSDictionary* draft = [editor lookValue];
  [editor resetLook:nil];
  Check(editor.field.colors.count == 1 && [RadiusLookHex(editor.field.colors.firstObject) isEqual:@"#7DAFEF"],
    @"The real Reset action resets the color draft without opening a menu or persisting");
  for (NSString* key in @[@"appearance", @"drawings", @"shiftWithTabs", @"takeSiteColor"])
    Check([[editor lookValue][key] isEqual:draft[key]], @"NUX Reset preserves unrelated Space settings");
  for (NSString* key in @[@"glass", @"grain", @"transparency"])
    Check([[editor lookValue][key] isEqual:RadiusDefaultLook(@"#7DAFEF")[key]], @"NUX Reset restores the material defaults too");
  [editor configureLook:draft];
  NoAction(@"Color selection never persists before Continue");
  [c renderSettingsAppearanceScene]; page = CheckPage(c, @"appearance");
  Check([c.configuration[@"nuxLook"] isEqual:draft], @"Rerender preserves the complete multi-color draft");
  Check([c.nuxColorDemo isKindOfClass:RadiusNuxImportWorkspacePreview.class], @"Rerender keeps the shared metadata-only preview");
  [page.primaryButton performClick:nil];
  ExpectAction(@{@"type":@"set-nux-color", @"color":selectedHex, @"look":draft}, @"Continue emits the complete look through the semantic color action");
  [page.secondaryButton performClick:nil];
  ExpectAction(@{@"type":@"password-setup", @"operation":@"show", @"sessionId":@"synthetic-session"},
    @"Skipping color opens password setup without saving the draft");
  [c clearScene]; [c renderPrivacyScene]; [actions removeAllObjects];
  [c chooseNuxColor:swatch]; [c confirmNuxColor:nil]; [c skipNuxColor:nil];
  NoAction(@"Stale color actions cannot persist or navigate from another phase");
  Dispose(c);
}

static void TestPerSpaceAppearance(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* c=Controller(size,appearance);
  NSDictionary* first=RadiusDefaultLook(@"#112233"),*second=RadiusDefaultLook(@"#445566");
  [c mergeConfigurationWithData:@{@"nuxLook":first,@"nuxColor":@"#112233",@"nuxWorkspace":@{
    @"selectedSpaceID":@"one",@"spaces":@[
      @{@"id":@"one",@"name":@"Engineering",@"selected":@YES,@"look":first,@"colorHex":@"#112233",@"previewItems":@[]},
      @{@"id":@"two",@"name":@"GTM",@"selected":@YES,@"look":second,@"colorHex":@"#445566",@"previewItems":@[]}]
  },@"passwordSetup":PasswordFixture(@"later",NO,NO)}];
  [actions removeAllObjects];[c renderSettingsAppearanceScene];
  RadiusSettingsOnboardingPage* page=CheckPage(c,@"appearance");
  RadiusSettingsColorEditor* editor=(id)ViewsOfClass(page,RadiusSettingsColorEditor.class).firstObject;
  Require(c.nuxColorDemo.onSelectWorkspace!=nil,@"Appearance explicitly enables only Space selection");
  NSArray* buttons=[c.nuxColorDemo.prototypeView accessibilityChildren];
  Check(buttons.count==2,@"Both imported Spaces are accessible in the preview footer");
  NSButton* swatch=[NSButton new];swatch.identifier=@"#AA2233";[c chooseNuxColor:swatch];
  [editor.grainSlider accessibilityPerformIncrement];
  [editor.glassSlider accessibilityPerformDecrement];
  NSDictionary* draftOne=[editor lookValue];
  NSButton* gtm=[c.nuxColorDemo.prototypeView accessibilityChildren].lastObject;
  NSPoint location=[c.nuxColorDemo.superview convertPoint:NSMakePoint(NSMidX(gtm.bounds),NSMidY(gtm.bounds)) fromView:gtm];
  Check([c.nuxColorDemo hitTest:location]==gtm,@"Mouse input reaches the actual Space button through the passive preview");
  // Dispatch the actual target/action without NSButton's synthetic press hold,
  // which can outlast the 80 ms animation we inspect immediately afterward.
  [gtm sendAction:gtm.action to:gtm.target];
  CALayer* switchingLayer=nil;
  for(NSView* view in Descendants(c.nuxColorDemo.prototypeView))
    if([view.layer animationForKey:kCATransition]){switchingLayer=view.layer;break;}
  if(!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion){
    CATransition* motion=(id)[switchingLayer animationForKey:kCATransition];
    Check([motion.type isEqual:kCATransitionPush]&&[motion.subtype isEqual:kCATransitionFromRight]&&fabs(motion.duration-RadiusInteractionDuration)<0.001,@"Next Space uses the shared directional 80 ms sidebar transition");
  }
  Check([[c.nuxColorDemo.prototypeView valueForKey:@"workspaceName"] isEqual:@"GTM"]&&[RadiusLookHex(editor.field.colors.firstObject)isEqual:@"#445566"],@"Switching Spaces updates the sidebar and restores that Space's original colors");
  Check([c.configuration[@"nuxSpaceLooks"] count]==1&&[c.configuration[@"nuxSpaceLooks"][@"one"]isEqual:draftOne],@"Switching is not an edit and cannot overwrite another Space's draft");
  Check(editor.grainSlider.doubleValue==[second[@"grain"] doubleValue]&&editor.glassSlider.glass==[second[@"glass"] boolValue],
    @"Switching Spaces restores that Space's grain and glass");
  swatch.identifier=@"#22BB44";[c chooseNuxColor:swatch];
  [editor.grainSlider accessibilityPerformIncrement];[editor.grainSlider accessibilityPerformIncrement];
  NSDictionary* draftTwo=[editor lookValue];
  NSButton* returnSpace=[c.nuxColorDemo.prototypeView accessibilityChildren].firstObject;
  [returnSpace sendAction:returnSpace.action to:returnSpace.target];
  if(!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion)
    Check([[(CATransition*)[switchingLayer animationForKey:kCATransition] subtype]isEqual:kCATransitionFromLeft],@"Switching back reverses the animation direction");
  Check([[editor lookValue]isEqual:draftOne],@"Returning to the first Space restores its independent draft");
  NoAction(@"Space selection and draft edits do not persist or navigate");
  [c renderSettingsAppearanceScene];page=CheckPage(c,@"appearance");
  Check([c.configuration[@"nuxSpaceLooks"][@"two"]isEqual:draftTwo],@"Rerender retains the other Space's draft");
  [page.primaryButton performClick:nil];
  ExpectAction(@{@"type":@"set-nux-color",@"color":@"#AA2233",@"look":draftOne,@"spaceLooks":@{@"one":draftOne,@"two":draftTwo}},@"Continue commits all edited Space colors together");
  [page.secondaryButton performClick:nil];
  ExpectAction(@{@"type":@"password-setup",@"operation":@"show",@"sessionId":@"synthetic-session"},@"Not now sends no color changes");
  Dispose(c);
}

static void CheckAccountMethodLayout(RadiusNuxWindowController* c, BOOL hasError) {
  NSButton* signIn = c.accountLoginButton;
  Check(signIn.focusRingType==NSFocusRingTypeNone,@"Account sign-in suppresses the automatic blue focus ring without changing the key loop");
  Require(signIn != nil && c.accountApiKeyButton != nil && c.apiKeyCancelButton != nil,
    @"Account-method modal retains all three Settings actions");
  Check([c.apiKeyModal.identifier isEqual:@"nux-account-auth-modal"] &&
    NSWidth(c.apiKeyModal.bounds) == 456 && NSHeight(c.apiKeyModal.bounds) == (hasError ? 228 : 180),
    @"Account-method modal expands only for an error and otherwise uses its compact 456x180 card");
  Check(NSContainsRect(c.apiKeyOverlay.bounds, c.apiKeyModal.frame) &&
    fabs(NSMidX(c.apiKeyModal.frame)-NSMidX(c.apiKeyOverlay.bounds)) <= 0.5 &&
    fabs(NSMidY(c.apiKeyModal.frame)-NSMidY(c.apiKeyOverlay.bounds)) <= 0.5,
    @"Account-method modal stays centered and contained in normal, busy and error states");
  NSArray<NSButton*>* methodActions = @[c.accountApiKeyButton, c.apiKeyCancelButton, signIn];
  for (NSButton* button in methodActions) {
    Require([button isKindOfClass:RadiusSettingsActionButton.class], @"Account methods use actual Settings action controls");
    RadiusSettingsActionButton* action = (RadiusSettingsActionButton*)button;
    NSRect frame = [button convertRect:button.bounds toView:c.apiKeyModal];
    Check(action.onboardingStyle && fabs(NSWidth(frame)-action.preferredActionWidth) < 0.01 && NSHeight(frame) == 36,
      @"The dynamic footer budget fits intrinsic widths, including the complete Opening browser label");
    Check(NSContainsRect(c.apiKeyModal.bounds, frame) && NSMinY(frame) == NSHeight(c.apiKeyModal.bounds)-60,
      @"All three account-method actions stay grouped in the compact bottom row");
    for (NSButton* other in methodActions) if (button != other)
      Check(!NSIntersectsRect(frame, [other convertRect:other.bounds toView:c.apiKeyModal]),
        @"Intrinsic account-method actions do not overlap");
    for (NSTextField* text in ViewsOfClass(c.apiKeyModal, NSTextField.class)) if (!text.hidden && text.stringValue.length)
      Check(!NSIntersectsRect(frame, [text convertRect:text.bounds toView:c.apiKeyModal]),
        @"Account-method title, body and error never overlap the footer actions");
  }
  Check(c.accountApiKeyButton.plain && NSMinX(c.accountApiKeyButton.frame) == 24,
    @"Use an API key remains a leading tertiary action in the same footer");
  Check(c.apiKeyErrorLabel.hidden == !hasError,
    @"Only an actual connection error shows the expanded error block");
  if (hasError) Check(NSContainsRect(c.apiKeyModal.bounds, c.apiKeyErrorLabel.frame),
    @"The expanded connection error stays inside the modal");
  Check(ModalDefault(c.apiKeyOverlay, @selector(chooseSelectedAgentAccountAuth:)) == signIn &&
    signIn.keyEquivalentModifierMask == 0 && c.apiKeyCancelButton.keyEquivalent.length == 0 &&
    c.accountApiKeyButton.keyEquivalent.length == 0,
    @"Sign in remains the sole unmodified Return action across all modal states");
}

static void TestFinishing(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* c = Controller(size, appearance);
  [actions removeAllObjects]; [c renderSubscriptionScene]; CheckPage(c, @"subscription");
  NoAction(@"Empty agent catalog does not auto-connect a harness");
  Check(!c.subscriptionDetailLabel.hidden && [c.subscriptionDetailLabel.stringValue containsString:@"No agents are available"],
    @"The genuine empty-agent message remains visible");
  Check(!c.subscriptionNextButton.enabled, @"Continue is disabled without an authenticated harness selection");
  [c mergeConfigurationWithData:@{@"agentHarnesses":@[
      @{@"id":@"synthetic-connected", @"label":@"Synthetic connected agent", @"setupLanes":@[]},
      @{@"id":@"synthetic-offline", @"label":@"Synthetic offline agent", @"setupLanes":@[
        @{@"id":@"synthetic-oauth", @"credentialType":@"oauth", @"label":@"Account", @"primaryActionLabel":@"Sign in"},
        @{@"id":@"synthetic-api-key", @"credentialType":@"api-key", @"label":@"API key"}]},
      @{@"id":@"synthetic-connected", @"label":@"Duplicate must not render"}, @{}],
    @"authenticatedHarnesses":@[@"synthetic-connected"]}];
  [c clearScene]; [c renderSubscriptionScene]; CheckPage(c, @"subscription");
  Check(c.subscriptionOptionButtons.count == 2, @"Agent catalog ignores empty and duplicate identities");
  Check(c.subscriptionNextButton.enabled && [c.selectedSubscriptionProvider isEqual:@"synthetic-connected"],
    @"Already authenticated fixture enables continuation without connecting");
  Check([(NSButton*)c.subscriptionOptionButtons[@"synthetic-connected"] state] == NSControlStateValueOn,
    @"Shared agent row displays the selected state");
  RadiusSettingsOnboardingChoice* offline = c.subscriptionOptionButtons[@"synthetic-offline"];
  Check([offline isKindOfClass:RadiusSettingsOnboardingChoice.class] && [offline isKindOfClass:RadiusSettingsPreviewChoice.class],
    @"Agent icons subclass the shared Settings preview choice, not a Settings row");
  [offline performClick:nil];
  Check([c.selectedSubscriptionProvider isEqual:@"synthetic-offline"] && offline.state == NSControlStateValueOn,
    @"Unauthenticated agent can be selected without pretending it is connected");
  Check(![c hasAuthenticatedSubscriptionSelection] && !offline.connected && c.subscriptionNextButton.enabled,
    @"Unconnected selection enables Connect, never authenticated Continue");
  Check([c.subscriptionNextButton.title isEqual:@"Connect Synthetic offline agent"], @"Footer names the selected agent");
  Check(((RadiusSettingsActionButton*)c.subscriptionNextButton).minimumActionWidth==0,
    @"Agent Connect sizes to its current label rather than reserving a wide empty suffix");
  Check(offline.animatesAgentSelection && offline.agentSelectionRing && !offline.agentSelectionRing.hidden &&
    offline.agentSelectionRing.path != NULL,
    @"Selected agent has a native outline independent of connection status");
  [offline.effectiveAppearance performAsCurrentDrawingAppearance:^{
    Check(CGColorEqualToColor(offline.agentSelectionRing.strokeColor, NSColor.systemBlueColor.CGColor),
      @"Selected agent outline uses system blue in each appearance");
  }];
  RadiusSettingsOnboardingChoice* previous=c.subscriptionOptionButtons[@"synthetic-connected"];
  [previous layoutSubtreeIfNeeded];
  Require(previous.connectedBadge!=nil&&!previous.connectedBadge.hidden,@"Connected agents have a visible badge overlay");
  Check(previous.connectedBadge.layer.zPosition>previous.agentSelectionRing.zPosition,
    @"The connected badge is above the blue selection outline, never underneath it");
  Check(NSContainsRect(previous.bounds,previous.connectedBadge.frame),@"Badge and separator are not clipped at the icon corner");
  Check([previous.connectedBadge hitTest:NSZeroPoint]==nil&&!previous.connectedBadge.isAccessibilityElement,
    @"The decorative connection badge does not steal selection clicks or accessibility focus");
  NSPoint badgePoint=NSMakePoint(NSMidX(previous.connectedBadge.frame),NSMidY(previous.connectedBadge.frame));
  Check([previous hitTest:[previous convertPoint:badgePoint toView:previous.superview]]==previous,
    @"Clicking the connected badge still selects its agent");
  previous.connected=NO;[previous layoutSubtreeIfNeeded];
  Check(previous.connectedBadge.hidden,@"Disconnecting immediately hides the badge");
  previous.connected=YES;[previous layoutSubtreeIfNeeded];
  Check(!previous.connectedBadge.hidden,@"Reconnecting restores the same badge overlay");
  Check(previous.agentSelectionRing.hidden && previous.agentSelectionRing.animationKeys.count==0,
    @"Changing agents clears the outgoing outline and any in-flight selection motion");
  Check(c.apiKeyOverlay == nil && c.pendingHarnessId.length == 0, @"Selection alone never opens a connection modal");
  Check(c.subscriptionDetailLabel.hidden && c.subscriptionDetailLabel.stringValue.length == 0,
    @"Selected agent has no redundant CLI/API-key method label");
  for (NSTextField* label in ViewsOfClass(c.currentSceneContainer, NSTextField.class)) if (!label.hidden)
    Check(![label.stringValue isEqual:@"CLI"] && ![label.stringValue isEqual:@"API Key"] &&
      ![label.stringValue isEqual:@"CLI / API Key"], @"Agent selection omits obsolete standalone method labels");
  NoAction(@"Catalog and selection updates never invoke a provider");
  [c navigateForward:nil];
  Check([c.phase isEqual:@"subscription"] && c.apiKeyOverlay != nil && [c.pendingHarnessId isEqual:@"synthetic-offline"],
    @"Explicit footer Connect opens setup but never advances an unauthenticated agent");
  NoAction(@"Opening the Connect modal is not authentication consent");
  NSButton* signIn = ModalDefault(c.apiKeyOverlay, @selector(chooseSelectedAgentAccountAuth:));
  Check(c.apiKeyField == nil && c.apiKeyConnectButton == nil, @"Sign-in method has no inline API-key form or ambiguous Return target");
  NSButton* useKey = nil;
  for (NSButton* button in ViewsOfClass(c.apiKeyOverlay, NSButton.class))
    if (button.action == @selector(chooseNuxApiKeyMethod:)) useKey = button;
  Require(useKey != nil && useKey.keyEquivalent.length == 0, @"Use API key is an explicit non-default secondary action");
  CheckAccountMethodLayout(c, NO);
  NSArray<NSButton*>* methodActions = @[useKey, c.apiKeyCancelButton, signIn];
  Check(signIn.keyEquivalentModifierMask == 0 && c.apiKeyCancelButton.keyEquivalent.length == 0 &&
    [c activeForwardActionButton] == signIn, @"Only Sign in owns unmodified Return while the method modal is open");
  NSMutableSet<NSView*>* tabVisited = [NSMutableSet set];
  NSView* next = signIn;
  for (NSUInteger index = 0; index < methodActions.count; index++) {
    if (!next) break;
    [tabVisited addObject:next]; next = next.nextKeyView;
  }
  Check(next == signIn && [tabVisited isEqualToSet:[NSSet setWithArray:methodActions]],
    @"The method modal's closed Tab loop reaches API key, Cancel and Sign in exactly once");
  Check(c.apiKeyCancelButton.nextKeyView == signIn && useKey.nextKeyView == c.apiKeyCancelButton,
    @"Tab follows the grouped footer's left-to-right action order");
  NSView* originalMethodModal = c.apiKeyOverlay;
  [c chooseSelectedAgentAccountAuth:useKey];
  [c chooseSelectedAgentAccountAuth:nil];
  [c chooseNuxApiKeyMethod:signIn];
  Check(c.apiKeyOverlay == originalMethodModal && !c.harnessConnectionBusy,
    @"Unrelated or absent senders cannot start account auth or switch methods");
  NoAction(@"Wrong-sender method actions emit no connection request");
  [signIn performClick:nil];
  ExpectAction(@{@"type":@"connect-harness", @"harnessId":@"synthetic-offline", @"setupLaneId":@"synthetic-oauth"},
    @"Sign-in Return requests only the selected account lane, never a credential payload");
  Check(c.harnessConnectionBusy && !signIn.enabled && !useKey.enabled, @"Account request disables repeated submission and API-key switching");
  CheckAccountMethodLayout(c, NO);
  [c chooseSelectedAgentAccountAuth:signIn];
  Check(c.harnessConnectionBusy && c.apiKeyOverlay == originalMethodModal,
    @"Direct duplicate Sign in preserves the one active account request");
  NoAction(@"Direct duplicate Sign in cannot bypass the busy guard");
  NSView* accountModal = c.apiKeyOverlay;
  [c chooseNuxApiKeyMethod:useKey];
  Check(c.apiKeyOverlay == accountModal, @"Busy account sign-in cannot switch to an API-key form");
  NoAction(@"Switching methods while busy is inert");
  [c updateHarnessConnectionBusy:NO error:@"Synthetic retry error"];
  Check(signIn.enabled && useKey.enabled && [c.apiKeyErrorLabel.stringValue isEqual:@"Synthetic retry error"], @"Connection errors retain the selected method and restore retry");
  CheckAccountMethodLayout(c, YES);
  [c updateHarnessConnectionBusy:NO error:@""];
  CheckAccountMethodLayout(c, NO);
  Check([signIn.title isEqual:c.accountLoginButtonDefaultTitle], @"Clearing the error restores the original Sign in label");
  NoAction(@"Busy, error and cleared modal layout changes never start another connection");
  [useKey performClick:nil];
  NSButton* submitKey = ModalDefault(c.apiKeyOverlay, @selector(submitApiKeyModal:));
  Check([c.apiKeyField isKindOfClass:NSSecureTextField.class] && c.accountLoginButton == nil,
    @"API-key form uses secure native input and removes the old sign-in default");
  NoAction(@"Opening the API-key form cannot send credentials");
  for (NSNumber* busy in @[@NO, @YES, @NO]) {
    [c updateHarnessConnectionBusy:busy.boolValue error:@""];
    RadiusSettingsActionButton* connect = (RadiusSettingsActionButton*)c.apiKeyConnectButton;
    RadiusSettingsActionButton* cancel = (RadiusSettingsActionButton*)c.apiKeyCancelButton;
    for (RadiusSettingsActionButton* button in @[cancel, connect]) {
      Check(NSWidth(button.frame) == button.preferredActionWidth && NSHeight(button.frame) == 38,
        @"API-key actions use content-sized shared padding while retaining their height");
      Check(NSContainsRect(c.apiKeyModal.bounds, button.frame), @"API-key actions remain inside their modal");
      Check(NSWidth([button actionTitleRect]) >= ceil([button.title sizeWithAttributes:@{NSFontAttributeName:button.font}].width),
        @"API-key action titles fit in both idle and connecting states");
    }
    Check(NSMinX(connect.frame) - NSMaxX(cancel.frame) == 12 &&
      NSWidth(c.apiKeyModal.bounds) - NSMaxX(connect.frame) == 28,
      @"Content-sized API-key actions retain the footer gap and trailing alignment");
    Check([connect hasReturnKeyBadge] && [connect.keyEquivalent isEqual:@"\r"] &&
      connect.keyEquivalentModifierMask == 0, @"Compact Connect retains its Return badge and shortcut");
  }
  NoAction(@"Resizing API-key actions for connection state never sends credentials");
  NSView* keyModal = c.apiKeyOverlay;
  NSSecureTextField* keyField = (NSSecureTextField*)c.apiKeyField;
  [c chooseSelectedAgentAccountAuth:signIn];
  [c chooseNuxApiKeyMethod:useKey];
  Check(c.apiKeyOverlay == keyModal && c.apiKeyField == keyField && !c.harnessConnectionBusy,
    @"Stale account-method controls cannot replace the current API-key form or start auth");
  NoAction(@"Stale Sign in and API-key method senders emit no connection request");
  [submitKey performClick:nil]; NoAction(@"An empty API key cannot reach the connection callback");
  for (NSButton* button in ViewsOfClass(c.apiKeyOverlay, NSButton.class)) {
    if (button.action == @selector(submitApiKeyModal:) || button.action == @selector(cancelApiKeyModal:))
      Check([button isKindOfClass:RadiusSettingsActionButton.class] && [(RadiusSettingsActionButton*)button onboardingStyle],
        @"Connection modal actions use the same shared neutral buttons");
  }
  [c clearSettingsFinishOverlays]; c.pendingHarnessId = @"";
  [c selectSubscriptionProviderId:@"synthetic-connected"]; [c navigateForward:nil];
  Check([SemanticActions() isEqual:@[@{@"type":@"subscription-continued", @"harnessId":@"synthetic-connected"},
    @{@"type":@"start-import"}]], @"Authenticated continuation requests import directly without the removed explainer");
  [actions removeAllObjects];
  Check(![c.phase isEqual:@"postcard"], @"Agent continuation never displays the removed postcard page");
  [c clearScene]; [c renderSubscriptionScene]; [actions removeAllObjects];
  BOOL startupEmittedBeforeBack = c.startupAnimationCompletionEmitted;
  [c navigateBackward:nil];
  Check([c.phase isEqual:@"auth"] && c.authSubmitButton != nil,
    @"Back from agent selection returns directly to account auth, skipping removed welcome");
  if (!startupEmittedBeforeBack)
    ExpectAction(@{@"type":@"startup-animation-complete"}, @"First auth render via Back emits only startup completion, never reconnect or import");
  else NoAction(@"Back to previously rendered account auth does not reconnect or import");
  [c clearScene]; [c renderSubscriptionScene]; [actions removeAllObjects]; [c skipSubscription:nil];
  Check([c.phase isEqual:@"subscription"] && c.skipSubscriptionOverlay != nil, @"Later opens confirmation before skipping agent setup");
  NoAction(@"Opening Later confirmation never advances");
  NSButton* chooseAgent=ModalDefault(c.skipSubscriptionOverlay, @selector(dismissSkipSubscriptionConfirmation:));
  Check([chooseAgent.title isEqual:@"Choose an agent"] && chooseAgent.keyEquivalentModifierMask==0,
    @"Skip confirmation's unmodified Return still chooses an agent, never skips setup");
  NSArray* skipModalButtons=ViewsOfClass(c.skipSubscriptionModal,NSButton.class);
  Require(skipModalButtons.count==2,@"Compact skip confirmation has exactly its two explicit actions");
  for(NSButton* button in skipModalButtons){
    Require([button isKindOfClass:RadiusSettingsActionButton.class],@"Compact modal reuses the actual Settings action control");
    RadiusSettingsActionButton* action=(RadiusSettingsActionButton*)button;
    Check(fabs(NSWidth(action.frame)-action.preferredActionWidth)<0.01,
      @"Each skip-modal button uses its own intrinsic label/keycap width instead of a fixed oversized width");
    Check(NSHeight(action.frame)==36,@"Compact skip-modal buttons use the shared 36-point action height");
    Check(NSContainsRect(c.skipSubscriptionModal.bounds,action.frame),@"Intrinsic modal actions fit within the compact card");
    if(button!=chooseAgent)Check(button.action==@selector(confirmSkipSubscription:) && button.keyEquivalent.length==0,
      @"Skip for now stays explicit and does not receive Return");
  }
  Check(NSHeight(c.skipSubscriptionModal.frame)==202,@"Skip confirmation uses the compact 202-point card");
  Check(!NSIntersectsRect([(NSButton*)skipModalButtons[0] frame],[(NSButton*)skipModalButtons[1] frame]),
    @"Intrinsic skip-modal actions never overlap");
  [chooseAgent performClick:nil]; NoAction(@"Return's Choose an agent action dismisses confirmation without skipping or importing");
  [c skipSubscription:nil]; [c confirmSkipSubscription:nil];
  Check([SemanticActions() isEqual:@[@{@"type":@"subscription-skipped"}, @{@"type":@"start-import"}]],
    @"Only explicit Later confirmation skips connection and requests import directly");
  [actions removeAllObjects];
  Check(![c.phase isEqual:@"postcard"], @"Agent skip never displays the removed postcard page");
  [c clearScene]; [c renderPrivacyScene]; CheckPage(c, @"default-browser");
  [actions removeAllObjects];
  [c selectPrivacyChoice:@"yes"];[c confirmPrivacyChoice:nil];[c choosePrivacyOption:nil];
  NoAction(@"Legacy Adblock controls cannot change preferences");
  for(NSTextField* text in ViewsOfClass(c.currentSceneContainer,NSTextField.class))
    Check(![text.stringValue containsString:@"Block ads"]&&! [text.stringValue containsString:@"Adblock"],
      @"Legacy privacy replay bypasses the removed screen");
  [c clearScene]; [c renderDefaultBrowserScene]; CheckPage(c, @"default-browser");
  [actions removeAllObjects];
  c.selectedDefaultBrowserChoice=@"";
  [c renderDefaultBrowserScene];
  Check([c.selectedDefaultBrowserChoice isEqual:@"yes"] && c.defaultBrowserOptionButtons.count==0 &&
    c.defaultBrowserNextButton.enabled,@"Make Default is available without a toggle or a prior selection");
  Check([c.defaultBrowserNextButton.title isEqual:@"Make Default"],@"The primary action says Make Default");
  NoAction(@"Default-browser preselection does not request a system change");
  NSArray* previews=ViewsOfClass(c.currentSceneContainer,RadiusNuxExternalLinksPreview.class);
  Require(previews.count==1,@"Default-browser page has exactly one external-links illustration");
  RadiusNuxExternalLinksPreview* links=previews.firstObject;
  CheckExistingPrototype(links.browser);
  Check(NSContainsRect(links.superview.bounds,links.frame)&&[links hitTest:NSZeroPoint]==nil&&
    !links.acceptsFirstResponder&&links.accessibilityChildren.count==0,
    @"External-links illustration stays contained and cannot intercept choices or keyboard focus");
  Check(links.appIcons.count==3,@"Mail, Messages and Slack remain present");
  for(NSUInteger i=0;i<3;i++){
    NSString* name=@[@"mail",@"messages",@"slack"][i];
    NSImage* asset=SettingsAssetImage([NSString stringWithFormat:@"settings/nux/external-links/%@.png",name]);
    Check(asset!=nil&&[links.appIcons[i].appImage.TIFFRepresentation isEqual:asset.TIFFRepresentation],
      @"App icons render the extracted installed artwork without redrawing or tinting");
    Check(NSEqualSizes(links.appIcons[i].frame.size,NSMakeSize(72,72))&&links.appIcons[i].subviews.count==0,
      @"Source apps use large 72-point artwork with no caption views");
  }
  Check([RadiusNuxDocsFaviconDataURL() hasPrefix:@"data:image/png;base64,"]&&links.document.logo!=nil,
    @"Google Docs uses its bundled real favicon and product logo");
  Check([RadiusNuxDocsSymbolFont(20).familyName containsString:@"Material Symbols"],
    @"The Docs toolbar uses Google's real icon font, not system-symbol substitutes");
  Check(!links.document.hidden&&[links.documentTitle.stringValue isEqual:@"Launch notes"],
    @"Launch notes is visible immediately without waiting for playback");
  Check([[links.browser.prototypeView valueForKey:@"nativeSidebarTitles"]containsObject:@"Launch notes"]&&
    [[links.browser.prototypeView valueForKey:@"fixtureFaviconCount"]unsignedIntegerValue]==1,
    @"Launch notes has the real Google Docs favicon in the native sidebar");
  Check(links.subviews.count==5&&links.document.superview==links&&links.document.layer.zPosition>links.browser.layer.zPosition,
    @"Only the browser and three icons render; no popup or cursor overlays exist");
  Check(NSContainsRect(links.browser.frame,links.document.frame),@"Document fills the native content area");
  Check(![links respondsToSelector:NSSelectorFromString(@"updatePlayback")],@"No playback clock can hide Launch notes");
  NoAction(@"The still document never opens URLs or changes settings");
  RadiusSettingsOnboardingPage* linksPage=CheckPage(c,@"default-browser");
  Check(linksPage.browserPreview==links&&NSContainsRect(linksPage.body.bounds,links.frame)&&
    fabs(NSHeight(links.frame)-(NSHeight(linksPage.body.bounds)-16))<0.01,
    @"The browser uses the full body height previously reserved for the toggle");
  for(NSView* view in Descendants(linksPage))Check(![view.identifier isEqual:@"nux-default-browser-selector"],
    @"There is no toggle beneath the browser");
  links.hidden=YES;links.hidden=NO;
  [links layoutSubtreeIfNeeded];
  Check(!links.document.hidden&&[links.documentTitle.stringValue isEqual:@"Launch notes"],
    @"Hiding and revealing the preview preserves Launch notes");
  NSString* capture=NSProcessInfo.processInfo.environment[@"RADIUS_NUX_LINKS_CAPTURE_DIR"];
  if(capture.length){
    [linksPage layoutSubtreeIfNeeded];
    NSBitmapImageRep* bitmap=[linksPage bitmapImageRepForCachingDisplayInRect:linksPage.bounds];
    [linksPage cacheDisplayInRect:linksPage.bounds toBitmapImageRep:bitmap];
    NSString* name=[NSString stringWithFormat:@"links-%@-%.0f.png",[appearance isEqual:NSAppearanceNameAqua]?@"light":@"dark",size.width];
    Check([[bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}]
      writeToFile:[capture stringByAppendingPathComponent:name] atomically:YES],@"External-links native preview saved");
  }
  NSButton* defaultYes=c.defaultBrowserNextButton;
  RadiusSettingsActionButton* defaultNo=(RadiusSettingsActionButton*)linksPage.secondaryButton;
  Check([defaultNo.title isEqual:@"Not Now"]&&defaultNo.plain&&defaultNo.state==NSControlStateValueOff,
    @"Not Now has no idle background and reuses the shared hover-only button treatment");
  Check(defaultYes.superview==linksPage.footer&&defaultNo.superview==linksPage.footer&&
    NSMaxX(defaultNo.frame)<NSMinX(defaultYes.frame),@"Not Now sits immediately left of Make Default in the footer");
  Check(defaultYes.action==@selector(makeDefaultAndOpenRadius:)&&defaultNo.action==@selector(openRadiusWithoutDefault:),
    @"Each footer choice has an explicit action, not selection plus confirmation");
  Check([defaultYes.keyEquivalent isEqual:@"\r"]&&defaultNo.keyEquivalent.length==0,
    @"Return belongs only to Make Default");
  for(NSButton* button in @[defaultYes,defaultNo]){
    Check(NSContainsRect(button.superview.bounds,button.frame),@"Choice buttons remain contained");
    Check([button.title sizeWithAttributes:@{NSFontAttributeName:button.font}].width <= NSWidth(button.bounds)-28,
      @"Choice labels fit the shared button padding");
    Check(![button.accessibilityRole isEqual:NSAccessibilityRadioButtonRole],@"Footer actions are buttons, not radio choices");
  }
  for(NSTextField* text in ViewsOfClass(c.currentSceneContainer,NSTextField.class))
    Check(![text.stringValue containsString:@"Your other browsers stay available"],@"Removed browser footnote does not render");
  [defaultNo performClick:nil];
  ExpectAction(@{@"type":@"close"},@"Not Now immediately opens Radius without changing the default browser");
  [defaultYes performClick:nil];
  ExpectAction(@{@"type":@"set-default-browser"},@"Make Default explicitly overrides any old No and opens Radius through the completion handler");
  c.selectedDefaultBrowserChoice=@"no";
  [c renderDefaultBrowserScene];
  Check([c.selectedDefaultBrowserChoice isEqual:@"yes"]&&c.defaultBrowserNextButton.enabled,
    @"Rerender presents explicit actions regardless of a stale toggle value");
  NoAction(@"Rerendering the selected preference cannot change the system handler");
  c.selectedDefaultBrowserChoice=@"no";
  [c navigateForward:nil];
  ExpectAction(@{@"type":@"set-default-browser"}, @"Forward navigation follows the labeled primary action, never a stale selection");
  [c mergeConfigurationWithData:@{@"passwordSetup":PasswordFixture(@"later", NO, NO)}];
  [c navigateBackward:nil];
  ExpectAction(@{@"type":@"password-setup", @"operation":@"show", @"sessionId":@"synthetic-session"},
    @"Back from default browser goes directly to password setup, without Adblock or repeated import");
  [c clearScene]; [c renderStampRevealScene]; CheckPage(c, @"default-browser");
  Check([c.defaultBrowserNextButton.title isEqual:@"Make Default"],@"Legacy stamp replay routes to the final browser choice");
  Check(ViewsOfClass(c.currentSceneContainer,RadiusNuxExternalLinksPreview.class).count==1,
    @"Legacy stamp replay shows the external-links browser instead of a stamp");
  NoAction(@"Replaying the final page cannot finish without user input");
  Dispose(c);
}

static void TestImportResult(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* c = Controller(size, appearance);
  NSArray<NSDictionary*>* outcomes = @[
    @{@"id":@"synthetic-result", @"status":@"completed", @"detail":@"Synthetic import completed."},
    @{@"id":@"synthetic-result", @"status":@"partial", @"detail":@"Synthetic tabs imported; passwords unavailable."},
    @{@"id":@"synthetic-result", @"status":@"failed", @"detail":@"Synthetic import could not finish."},
    @{@"id":@"synthetic-result", @"status":@"cancelled", @"detail":@"Synthetic import was cancelled."},
    @{@"id":@"synthetic-result", @"status":@"skipped", @"detail":@"Synthetic import was skipped."},
    @{@"id":@"", @"status":@"failed", @"detail":@"No result identity"},
    @{},
  ];
  for (NSDictionary* outcome in outcomes) {
    [c mergeConfigurationWithData:@{@"importResult":outcome}];
    [c clearScene]; [actions removeAllObjects]; [c renderSettingsImportResultScene];
    RadiusSettingsOnboardingPage* page = CheckPage(c, @"appearance");
    Check([c.configuration[@"importResult"] isEqual:outcome], @"Every original import outcome remains stored without synthesizing a success");
    Check(page.primaryButton.action == @selector(confirmNuxColor:) && c.nuxConfirmationOverlay == nil &&
      ViewsOfClass(page,ModalScrimView.class).count == 0 &&
      Button(page, @"choose-source") == nil && Button(page, @"continue") == nil,
      @"All outcomes, including failure and cancellation, show appearance without a result page or modal");
    for (NSButton* button in ViewsOfClass(page,NSButton.class))
      Check(button.action != @selector(chooseNuxImportResult:), @"The appearance page contains no hidden legacy result action");
    NoAction(@"Routing any result to appearance emits no acknowledgement, import, credential or save callback");
    NSView* appearanceScene = c.currentSceneContainer;
    [c renderSettingsImportResultScene];
    Check(c.currentSceneContainer == appearanceScene, @"Repeated result routing preserves the active appearance scene");
    NoAction(@"Replayed outcomes cannot restart import or create callback loops");
    for (NSString* decision in @[@"continue", @"choose-source"]) {
      NSButton* stale = RadiusOnboardingAction(@"Legacy result", c, @selector(chooseNuxImportResult:), YES);
      stale.identifier = decision;
      [c chooseNuxImportResult:stale];
      Check(c.currentSceneContainer == appearanceScene && [c.configuration[@"importResult"] isEqual:outcome],
        @"Stale result actions preserve the current scene and the original outcome");
      NoAction(@"Neither legacy result decision can acknowledge or restart import from appearance");
    }
  }
  Dispose(c);
}

static void TestSharedPage(void) {
  for (NSString* appearance in @[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]) {
    RadiusSettingsActionButton* help = RadiusOnboardingAction(@"",nil,nil,NO);
    help.appearance = [NSAppearance appearanceNamed:appearance];
    help.image = [NSImage imageWithSystemSymbolName:@"questionmark.circle" accessibilityDescription:nil];
    help.imagePosition = NSImageOnly;
    help.plain = YES;
    for (NSNumber* width in @[@28,@34,@44]) for (NSNumber* state in @[@0,@1,@2]) {
      help.frame = NSMakeRect(0,0,width.doubleValue,34);
      help.hovered = state.intValue == 1; [help highlight:state.intValue == 2];
      NSRect icon = [help actionImageRect], background = [help actionBackgroundRect];
      Check(fabs(NSMidX(icon)-NSMidX(background))<0.01 && fabs(NSMidY(icon)-NSMidY(background))<0.01,
        @"Icon-only help stays centered in idle, hover and press at every width and appearance");
      Check(NSContainsRect(help.bounds,icon),@"Help glyph remains within its unchanged hit target");
    }
    NSString* artifacts = NSProcessInfo.processInfo.environment[@"RADIUS_NUX_HELP_ARTIFACT_DIR"];
    if (artifacts.length) {
      help.frame = NSMakeRect(0,0,34,34); help.hovered = YES; [help highlight:NO];
      NSBitmapImageRep* bitmap = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:nil pixelsWide:68 pixelsHigh:68
        bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
      [NSGraphicsContext saveGraphicsState];
      NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
      NSAffineTransform* scale = [NSAffineTransform transform]; [scale scaleBy:2]; [scale concat];
      [help.appearance performAsCurrentDrawingAppearance:^{
        [( [appearance isEqual:NSAppearanceNameAqua] ? NSColor.whiteColor : NSColor.blackColor) setFill];
        NSRectFill(help.bounds); [help drawRect:help.bounds];
      }];
      [NSGraphicsContext restoreGraphicsState];
      [NSFileManager.defaultManager createDirectoryAtPath:artifacts withIntermediateDirectories:YES attributes:nil error:nil];
      NSString* name = [appearance isEqual:NSAppearanceNameAqua] ? @"help-light.png" : @"help-dark.png";
      Check([[bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}]
        writeToFile:[artifacts stringByAppendingPathComponent:name] atomically:YES], @"Actual help control rendered for visual inspection");
    }
    help.title = @"Help"; help.frame = NSMakeRect(0,0,100,34);
    Check(fabs(NSMidX([help actionImageRect])-22)<0.01,@"Labeled onboarding actions retain their leading icon inset");
  }
  RadiusSettingsOnboardingPage* page = [[RadiusSettingsOnboardingPage alloc] initWithFrame:NSMakeRect(0,0,1180,720)
    title:@"Synthetic setup" subtitle:@"Settings components, synthetic metadata only" step:3 total:8];
  NSButton* primary = RadiusOnboardingAction(@"Continue", nil, nil, YES);
  NSButton* secondary = RadiusOnboardingAction(@"Later", nil, nil, NO);
  [page placePrimaryButton:primary secondaryButton:secondary];
  Check([primary isKindOfClass:RadiusSettingsActionButton.class] && [(RadiusSettingsActionButton*)primary prominent], @"Factory creates the actual prominent Settings action");
  Check([primary.keyEquivalent isEqual:@"\r"], @"Primary action keeps Return key equivalent");
  [page setDocumentHeight:1200];
  Check(NSHeight(page.body.bounds) == 1200 && NSHeight(page.bodyScroll.bounds) < 1200, @"Long content scrolls without moving the footer");
  page.frame = NSMakeRect(0,0,960,680); [page layout];
  NSRect centered = RadiusOnboardingCenteredBodyFrame(page, 2000, 100);
  Check(NSContainsRect(page.body.bounds, centered) && NSWidth(centered) <= NSWidth(page.body.bounds)-40, @"Centered groups clamp to the compact body width");
  Check(NSContainsRect(page.footer.bounds, primary.frame) && NSContainsRect(page.footer.bounds, secondary.frame), @"Footer actions relayout within compact bounds");
  for (NSNumber* width in @[@1180, @960, @480]) {
    page.frame = NSMakeRect(0,0,width.doubleValue,680); [page layout];
    CGFloat preferredWidth = [(RadiusSettingsActionButton*)secondary preferredActionWidth];
    Check((width.doubleValue >= 960 ? NSWidth(secondary.frame) == preferredWidth : NSWidth(secondary.frame) <= preferredWidth) && NSWidth(secondary.frame) < 92,
      @"Later uses shared content padding instead of the primary action minimum width");
    Check(NSHeight(secondary.frame) == 36 && NSMinX(primary.frame)-NSMaxX(secondary.frame) == RadiusSettingsStackGap,
      @"Compact Later retains footer height and spacing beside the primary action");
    Check(NSMinX(secondary.frame) >= NSMaxX(page.progress.frame) && NSContainsRect(page.footer.bounds,primary.frame),
      @"Compact footer actions remain clear of progress and within bounds");
  }
  [page placePrimaryButton:secondary secondaryButton:nil];
  Check(primary.superview == nil && secondary.superview == page.footer, @"Replacing footer actions removes obsolete controls");
  Check(RadiusInteractionDuration == 0.08, @"Shared short-interaction duration stays 80ms");
}

static void TestBrowserPreviewResize(void) {
  RadiusSettingsOnboardingPage* page = [[RadiusSettingsOnboardingPage alloc] initWithFrame:NSMakeRect(0,0,1180,720)
    title:@"Tutorial" subtitle:@"Synthetic browser dimensions" step:0 total:8];
  page.browserFocusedLayout = YES;
  NSView* preview = [[NSView alloc] initWithFrame:NSZeroRect];
  preview.autoresizingMask = NSViewNotSizable;
  [page.body addSubview:preview]; page.browserPreview = preview;
  [page placePrimaryButton:RadiusOnboardingAction(@"Continue",nil,nil,YES) secondaryButton:nil];
  NSArray<NSValue*>* sizes = @[[NSValue valueWithSize:NSMakeSize(1180,720)],
    [NSValue valueWithSize:NSMakeSize(960,720)], [NSValue valueWithSize:NSMakeSize(961,720)],
    [NSValue valueWithSize:NSMakeSize(1142,720)], [NSValue valueWithSize:NSMakeSize(1143,720)],
    [NSValue valueWithSize:NSMakeSize(1600,720)], [NSValue valueWithSize:NSMakeSize(960.5,720)],
    [NSValue valueWithSize:NSMakeSize(960,860)], [NSValue valueWithSize:NSMakeSize(960,680)],
    [NSValue valueWithSize:NSMakeSize(1180,720)]];
  for (NSValue* size in sizes) {
    [page setFrameSize:size.sizeValue]; [page layoutSubtreeIfNeeded];
    NSSize viewport = page.bodyScroll.contentView.bounds.size;
    CGFloat expectedWidth = MIN(960,viewport.width*0.84);
    NSRect expected = NSMakeRect((viewport.width-expectedWidth)/2,8,expectedWidth,MAX(0,viewport.height-16));
    Check(NSEqualSizes(page.body.bounds.size,viewport), @"Tutorial document follows the settled clip viewport after each resize");
    Check(fabs(preview.frame.origin.x-expected.origin.x)<0.01 && fabs(preview.frame.origin.y-expected.origin.y)<0.01 &&
      fabs(preview.frame.size.width-expected.size.width)<0.01 && fabs(preview.frame.size.height-expected.size.height)<0.01,
      [NSString stringWithFormat:@"One layout pass produces the centered capped preview: %@ expected %@ for page %@",
        NSStringFromRect(preview.frame),NSStringFromRect(expected),NSStringFromSize(size.sizeValue)]);
    Check(NSHeight(preview.frame) == MAX(0,size.sizeValue.height-196),
      @"Horizontal narrowing does not shorten the browser or change its header/footer allocation");
    NSRect stable = preview.frame;
    [page layoutSubtreeIfNeeded];
    Check(NSEqualRects(preview.frame,stable) && page.browserPreview==preview,
      @"Subsequent layout is stable without replacing the browser or needing a delayed repair");
  }
}

static void TestImport(NSSize size, NSString* appearance) {
  RadiusNuxWindowController* c = Controller(size, appearance);
  // Use a real scene solely as a hidden parent for each production subrenderer.
  void (^freshScene)(void) = ^{
    [c sceneContainerForPhase:@"import" animated:NO direction:0 resetTimers:YES];
    [actions removeAllObjects];
  };
  NuxImportCompletionProbe* helper = [NuxImportCompletionProbe new];
  helper.embeddedInNux = YES;
  freshScene(); helper.sourceContent = c.currentSceneContainer;
  NSArray* cards = @[@{@"browser":@"chrome", @"browserName":@"Chrome", @"profileCount":@2,
    @"profiles":@[@{@"id":@"synthetic-personal", @"name":@"Synthetic Personal"},
      @{@"id":@"synthetic-work", @"name":@"Synthetic Work"}],
    @"importItems":@[@{@"id":@"passwords", @"label":@"Passwords", @"requiresPasswordImport":@YES}]},
    @{@"browser":@"brave", @"browserName":@"Brave", @"profileCount":@0, @"profiles":@[], @"importItems":@[]}];
  [helper installNuxSourceInView:c.currentSceneContainer browserCards:cards warnings:@[] targetAppName:@"Radius"];
  RadiusSettingsOnboardingPage* page = CheckPage(c, @"import");
  Check(page.progress.total == 7 && page.progress.step == 3, @"Import progress agrees with the surrounding opted-in seven-step flow");
  Check(helper.browserCardButtons.count == 2, @"Actual source renderer creates both supplied browser choices");
  Check(!helper.nextButton.enabled, @"Import starts with no browser selected");
  NSButton* chrome = helper.browserCardButtons[@"chrome"];
  Check([chrome isKindOfClass:RadiusSettingsOnboardingChoice.class], @"Browser cards reuse the same Settings icon choice as agents");
  [chrome performClick:nil];
  Check(helper.nextButton.enabled && chrome.state == NSControlStateValueOn, @"Selecting readable Chrome enables the next selection page");
  Check([helper.nextButton.title isEqual:@"Import"], @"Browser choice begins reading all spaces with Import");
  Check(helper.nextButton.action == @selector(continueNuxSource:), @"Source Continue uses the current-page guard");
  Check(NSWidth(helper.nextButton.frame) <= 140, @"Continue is sized to its label and Return key, without excessive side padding");
  Check(helper.nuxProfileButton == nil && helper.nuxSourceDetails == nil,
    @"Browser selection has neither an inline Choose profiles button nor a profile-summary box");
  for (NSTextField* label in ViewsOfClass(page, NSTextField.class))
    Check(![label.stringValue containsString:@"Select a browser to see its profiles"], @"Source page has no redundant profile placeholder");
  NoAction(@"Browser selection does not start discovery, import, or permission access");
  Check(helper.completions == 0, @"Selecting a browser never completes consent");

  // A full-page profile picker covers the source page. Tab must stay in it.
  c.embeddedImportContentView=c.currentSceneContainer;
  [helper installNuxProfileSelectionInView:c.currentSceneContainer];
  [helper renderNuxProfileSelection:@"chrome"];
  c.embeddedImportForwardActionButton=helper.nuxProfileDoneButton;
  NSArray<NSView*>* keys=[c embeddedImportKeyboardNavigationViews];
  Check([keys containsObject:helper.nuxProfileDoneButton], @"Tab includes the active Profile picker action");
  Check(![keys containsObject:chrome] && ![keys containsObject:helper.nextButton], @"Tab excludes source actions covered by the Profile picker");

  // Toggle the actual profile rows without entering any app modal loop.
  freshScene();
  helper.sourceContent = [[FlippedView alloc] initWithFrame:c.currentSceneContainer.bounds];
  helper.passwordContent = [[FlippedView alloc] initWithFrame:c.currentSceneContainer.bounds];
  [c.currentSceneContainer addSubview:helper.sourceContent];
  [c.currentSceneContainer addSubview:helper.passwordContent];
  helper.nuxPasswordPromptImagePath = [[[NSString stringWithUTF8String:__FILE__] stringByDeletingLastPathComponent]
    stringByAppendingPathComponent:@"../../../assets/settings/browser-import/password-import-allow.png"];
  [helper installNuxPasswordConsentInView:helper.passwordContent];
  Check(helper.completions == 0 && !helper.importPasswords && !helper.nuxPasswordButton.enabled,
    @"Rendering the credential illustration cannot itself authorize an import");
  NoAction(@"Credential illustration rendering does not invoke a password provider");
  [helper showImportStepView:helper.sourceContent direction:1 animated:NO];
  [helper installNuxProfileSelectionInView:helper.sourceContent];
  [helper renderNuxProfileSelection:@"chrome"];
  page = CheckPage(c, @"import", helper.sourceContent);
  Check([page.titleLabel.stringValue isEqual:@"Choose your spaces"], @"Profile selection uses the common Spaces page");
  Check([helper.nuxProfileDoneButton.title isEqual:@"Import"] && [page.subtitleLabel.stringValue containsString:@"system prompt"],
    @"Selection contains the final Import action and saved-login permission explanation");
  CheckSpacesBodyCopy(page);
  Require(helper.nuxSpacesPreview != nil && [helper.nuxSpacesPreview isDescendantOf:page], @"Choose your spaces always shows the existing browser preview");
  CheckExistingPrototype(helper.nuxSpacesPreview);
  Check(![helper.nuxSpacesPreview isKindOfClass:RadiusSettingsNuxBrowserDemo.class] && helper.nuxSpacesPreview.workspaceJSON.length > 0,
    @"Imported-space preview requires real selection metadata instead of illustrative tutorial content");
  Require(helper.profileSelectionCheckboxes.count == 2, @"Both synthetic profiles render as actual controls");
  NSArray* includedBefore=[[helper selectedProfileIdsForSelectedBrowsers] copy];
  NSArray* spaceButtons=[helper.nuxSpacesPreview.prototypeView accessibilityChildren];
  Require(spaceButtons.count==2,@"Space review exposes both preview space buttons");
  NSButton* otherSpace=spaceButtons.lastObject;
  NSString* otherID=[otherSpace.identifier substringFromIndex:[@"nux-space/" length]];
  NSPoint spacePoint=[helper.nuxSpacesPreview.superview convertPoint:NSMakePoint(NSMidX(otherSpace.bounds),NSMidY(otherSpace.bounds)) fromView:otherSpace];
  Check([helper.nuxSpacesPreview hitTest:spacePoint]==otherSpace,@"Click reaches the preview space button during import review");
  Check(!RadiusNuxCanDragFromView(otherSpace,page),@"Space switching is not intercepted by background window dragging");
  [otherSpace performClick:nil];
  Check([helper.nuxPreviewProfileId isEqual:otherID]&&[helper.nuxSpacesPreview.workspace[@"selectedSpaceID"] isEqual:otherID],@"Clicking another dot switches the displayed imported workspace");
  Check([[helper selectedProfileIdsForSelectedBrowsers] isEqual:includedBefore]&&helper.completions==0,@"Preview navigation does not change import selection or continue the flow");
  [(NSButton*)[helper.nuxSpacesPreview.prototypeView accessibilityChildren].firstObject performClick:nil];
  Check(![helper.nuxPreviewProfileId isEqual:otherID],@"The user can switch back to the original space");
  for (NSButton* row in helper.profileSelectionCheckboxes.allValues) {
    Check([row isKindOfClass:RadiusSettingsImportChoiceRow.class], @"Profiles reuse Settings import choice rows");
    [row performClick:nil]; Check(row.state == NSControlStateValueOff, @"Profile checkbox updates from production selection state");
  }
  Check(!helper.nuxProfileDoneButton.enabled, @"Deselecting every profile gates Continue on the Spaces page");
  NoAction(@"Profile selection sends no execution or provider request");
  [helper.profileSelectionCheckboxes[@"synthetic-work"] performClick:nil];
  Check(helper.nuxProfileDoneButton.enabled && [[helper selectedProfileIdsForSelectedBrowsers] isEqual:@[@"synthetic-work"]], @"Re-selecting one profile restores the exact pending selection");
  Check(helper.completions == 0 && !helper.importPasswords, @"Space preview and selection do not themselves consent to importing");
  [helper confirmNuxPasswordImport:helper.nuxPasswordButton];
  Check(helper.completions == 0 && !helper.importPasswords, @"Hidden credential Import cannot authorize passwords");
  c.embeddedImportContentView = c.currentSceneContainer;
  c.embeddedImportForwardActionButton = helper.nuxProfileDoneButton;
  keys = [c embeddedImportKeyboardNavigationViews];
  Check([keys containsObject:helper.nuxProfileDoneButton] && ![keys containsObject:helper.nuxPasswordButton],
    @"Selection page owns the final keyboard Import action");
  [helper.nuxProfileDoneButton performClick:nil];
  Check(helper.completions == 1 && helper.modalResponse == NSModalResponseOK && helper.importPasswords && helper.nuxImportRequested,
    @"Explicit selection-page Import starts the import including saved logins");
  Check(helper.currentImportStepContent == helper.sourceContent && !helper.profileSelectionOverlay.hidden,
    @"No intermediate credential page is shown after selection");
  [helper confirmNuxPasswordImport:helper.nuxPasswordButton];
  [helper confirmNuxSpacesImport:helper.nuxProfileDoneButton];
  [helper nuxPasswordBack:nil];
  Check(helper.completions == 1 && helper.nuxImportRequested, @"Repeated Import and Back cannot authorize the same copy twice");
  NoAction(@"The import boundary still invokes no real provider in the synthetic helper");

  helper = [NuxImportCompletionProbe new]; helper.embeddedInNux = YES;
  freshScene();
  [helper installNuxChromeAccessInView:c.currentSceneContainer retry:YES];
  page = CheckPage(c, @"import");
  Check(page.primaryButton.action == @selector(requestChromeAccess:) && helper.chromeAccessErrorLabel.stringValue.length > 0,
    @"Chrome access retains explicit request action and retry explanation");
  Check(helper.chromeAccessPanel == nil, @"Rendering access instructions never opens a folder picker");
  Require(page.body.subviews.count == 1 && [page.body.subviews.firstObject isKindOfClass:RadiusNuxImportInstructionContent.class],
    @"Chrome folder permission reuses the responsive credential instruction component");
  RadiusNuxImportInstructionContent* access = (RadiusNuxImportInstructionContent*)page.body.subviews.firstObject;
  Check([access.identifier isEqual:@"nux-chrome-access-content"] && access.errorLabel == helper.chromeAccessErrorLabel &&
    [page.subtitleLabel.stringValue containsString:@"system dialog"] && access.centeredPrompt,
    @"Chrome uses the canonical centered access UI with folder-specific copy");
  Check(page.secondaryButton.action == @selector(skipChromeImport:) &&
    page.primaryButton.nextKeyView == page.secondaryButton && page.secondaryButton.nextKeyView == page.primaryButton,
    @"Chrome retains explicit Continue/Skip handlers and keyboard loop");
  Require([NSStringFromClass(access.illustration.class) isEqual:@"RadiusNuxKeychainPromptView"],
    @"Chrome and saved-login import mount the same Swift prompt");
  for (NSValue* resized in @[[NSValue valueWithSize:NSMakeSize(1180,720)],
    [NSValue valueWithSize:NSMakeSize(960,680)], [NSValue valueWithSize:size]]) {
    [page setFrameSize:resized.sizeValue]; [page layoutSubtreeIfNeeded]; [access layout];
    Check(NSContainsRect(page.body.bounds,access.frame)&&NSContainsRect(access.bounds,access.illustration.frame)&&
      NSContainsRect(access.bounds,access.errorLabel.frame),@"Centered Chrome prompt and retry remain contained");
    Check(fabs(NSMidX(access.illustration.frame)-NSMidX(access.bounds))<0.51 &&
      NSMinY(access.errorLabel.frame)>=NSMaxY(access.illustration.frame)+8,
      @"Chrome stays centered with its error below the illustration");
    Check(access.intro==nil&&access.instructions==nil,@"No obsolete two-column access page remains");
  }
  for (NSTextField* field in ViewsOfClass(page, NSTextField.class))
    Check(!field.editable, @"Chrome permission illustration collects no credentials or editable paths");
  Check(helper.completions == 0 && !helper.importPasswords && !helper.nuxImportRequested && helper.chromeAccessPanel == nil,
    @"Rendering and resizing Chrome instructions never opens permissions or starts import");
  NoAction(@"Chrome instruction checks invoke no system picker or provider");
  freshScene(); [helper installNuxSafariInView:c.currentSceneContainer];
  page = CheckPage(c, @"import");
  Check(helper.safariDropZone != nil && helper.safariDropZone.chooseAction == @selector(safariChooseArchive:) &&
    page.primaryButton.action == @selector(continueNuxSafariArchive:), @"Safari retains its drop/file chooser and separate Continue boundary");
  Check(!page.primaryButton.enabled, @"Safari cannot continue before an archive is selected");
  Check(helper.safariArchivePath.length == 0, @"Safari rendering never reads an archive");

  for (NSString* browser in @[@"arc", @"dia", @"safari", @"brave", @"edge", @"vivaldi", @"chromium"]) {
    freshScene();
    helper.selectedBrowserIds = [NSMutableArray arrayWithObject:browser];
    helper.browserProfiles[browser] = @[@{@"id":@"synthetic-space", @"name":@"Synthetic space"}];
    helper.selectedProfileIdsByBrowser[browser] = [NSMutableSet set];
    [helper installNuxProfileSelectionInView:c.currentSceneContainer];
    [helper renderNuxProfileSelection:browser]; page = CheckPage(c, @"import");
    CheckSpacesBodyCopy(page);
    NSButton* row = helper.profileSelectionCheckboxes[@"synthetic-space"];
    Require(row != nil, @"Every browser uses the same Spaces selection controls");
    Check([row isKindOfClass:RadiusSettingsImportChoiceRow.class] && !helper.nuxProfileDoneButton.enabled,
      @"Every browser requires a selected space before Import");
    CheckExistingPrototype(helper.nuxSpacesPreview);
    [row performClick:nil];
    Check(row.state == NSControlStateValueOn && helper.nuxProfileDoneButton.enabled &&
      [helper.selectedProfileIdsByBrowser[browser] containsObject:@"synthetic-space"], @"Universal space selection preserves its exact browser-scoped identity");
    [row performClick:nil];
    Check(row.state == NSControlStateValueOff && !helper.nuxProfileDoneButton.enabled, @"Clearing the selected space gates Import again");
    Check(!helper.importPasswords, @"Previewing a browser never authorizes password access");
    NoAction(@"Space selection never executes a real import");
  }

  freshScene(); helper.importContent = c.currentSceneContainer;
  [helper renderNuxProgress:@[@{@"id":@"tabs", @"label":@"Synthetic tabs"}] browserId:@"chrome"];
  page = CheckPage(c, @"import");
  Check(ViewsOfClass(page, NSProgressIndicator.class).count == 0 && ViewsOfClass(page, RadiusNuxImportTransferView.class).count == 1 && page.primaryButton == nil, @"Import progress uses the two-icon stream without a spinner or repeat-execution button");
  Check(RadiusNuxCanDragFromView(ViewsOfClass(page,RadiusNuxImportTransferView.class).firstObject,page),@"The entire import transfer artwork is a window drag surface");
  NoAction(@"All import subrenderers are metadata-only");

  // Empty discovery and Start Fresh: exercise the real action through its
  // completion boundary, then the password-summary continuation above.
  helper = [NuxImportCompletionProbe new]; helper.embeddedInNux = YES;
  freshScene(); helper.sourceContent = c.currentSceneContainer;
  [helper installNuxSourceInView:c.currentSceneContainer browserCards:@[] warnings:@[@"Synthetic discovery unavailable"] targetAppName:@"Radius"];
  page = CheckPage(c, @"import");
  Check(!helper.nextButton.enabled && page.secondaryButton.enabled, @"Empty discovery gates import but leaves Start Fresh available");
  [page.secondaryButton performClick:nil];
  Check(helper.completions == 1 && helper.modalResponse == kBrowserImportNextResponse && !helper.importPasswords,
    @"Start Fresh uses the existing non-password next response");
  Check([helper.selectedBrowserIds isEqual:@[kBrowserImportManualPasswordsChoiceId]] && [helper selectedProfileIdsForSelectedBrowsers].count == 0,
    @"Start Fresh passes the confirmed-empty sentinel without source profiles");
  NoAction(@"Start Fresh never invokes a real importer");
  Dispose(c);
}

static void TestApplePasswordFeatureGate(void) {
  unsetenv("RADIUS_NUX_APPLE_PASSWORDS");
  Check(!RadiusNuxApplePasswordsEnabled(),@"Apple Passwords onboarding defaults off");
  for(NSString* appearance in @[NSAppearanceNameAqua,NSAppearanceNameDarkAqua]){
    RadiusNuxWindowController* c=Controller(NSMakeSize(1180,720),appearance);
    [actions removeAllObjects];[c renderPasswordSetupScene];
    RadiusSettingsOnboardingPage* page=(id)ViewsOfClass(c.currentSceneContainer,RadiusSettingsOnboardingPage.class).firstObject;
    Check([c.phase isEqual:@"default-browser"]&&page.progress.total==6&&page.progress.step==5,@"Disabled password phase routes to the final, sixth setup step");
    [c navigateBackward:nil];
    Check([c.phase isEqual:@"appearance"],@"Default-browser Back returns directly to colors when passwords are hidden");
    [c performPasswordSetupAction:[NSButton new]];
    NoAction(@"Hidden password controls cannot perform stale actions");
    [c renderSettingsStampScene];
    page=(id)ViewsOfClass(c.currentSceneContainer,RadiusSettingsOnboardingPage.class).firstObject;
    Check([c.phase isEqual:@"default-browser"]&&page.progress.total==6&&page.progress.step==5,@"Legacy stamp replay uses the final visible browser-choice mark");
    Dispose(c);
  }
  setenv("RADIUS_NUX_APPLE_PASSWORDS","1",1);
  Check(RadiusNuxApplePasswordsEnabled(),@"Explicit development opt-in retains the deferred page");
}

int main(int argc, char** argv) { @autoreleasepool {
  setvbuf(stdout, nullptr, _IOLBF, 0);
  NSString* suite = argc > 1 ? [NSString stringWithUTF8String:argv[1]] : @"all";
  Require(argc <= 2 && [@[ @"all", @"shared", @"unboxing", @"intro", @"auth", @"appearance", @"password", @"finishing", @"import", @"result" ] containsObject:suite],
    @"Usage: nux-settings-components [all|shared|unboxing|intro|auth|appearance|password|finishing|import|result]");
  BOOL (^run)(NSString*) = ^BOOL(NSString* name) { return [suite isEqual:@"all"] || [suite isEqual:name]; };
  [NSApplication sharedApplication]; [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
  // Exercise direct links-page entry before the tutorial/test bootstrap can
  // populate the shared content-frame function pointer and mask a blank page.
  @autoreleasepool {
    RadiusNuxExternalLinksPreview* direct=[[RadiusNuxExternalLinksPreview alloc]initWithFrame:NSMakeRect(0,0,960,520)];
    Check(RadiusNuxPreviewContentFrame!=nullptr&&!NSIsEmptyRect(direct.document.frame)&&
      NSWidth(direct.document.frame)>400&&NSHeight(direct.document.frame)>400,
      @"Cold direct entry initializes the content-frame ABI and visibly sizes Launch notes");
  }
  Require(RadiusNuxLoadExistingPreview(), @"Required Swift preview library and entry points must load before any suite runs");
  actions = [NSMutableArray array];
  gNuxCallbackEnv = reinterpret_cast<napi_env>(1); gNuxOnActionRef = reinterpret_cast<napi_ref>(1);
  TestApplePasswordFeatureGate();
  if(run(@"appearance"))TestSharedPickerControls();
  if (run(@"shared")) { TestSharedPage(); TestBrowserPreviewResize(); }
  if (run(@"unboxing")) TestUnboxingProjection();
  if (run(@"intro")) {
    TestWindowlessChatContract();
    TestPassiveChatNavigationPolicy();
    TestBundledChatDocumentContract();
  }
  for (NSString* appearance in @[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]) {
    for (NSValue* value in @[[NSValue valueWithSize:NSMakeSize(1180,720)], [NSValue valueWithSize:NSMakeSize(960,680)]]) {
      // Release each viewport's temporary AppKit/SwiftUI graphs before creating
      // the next one; retaining every synthetic page exhausts AttributeGraph.
      @autoreleasepool {
      fprintf(stdout, "Testing synthetic NUX: %s %.0fx%.0f\n", appearance.UTF8String, value.sizeValue.width, value.sizeValue.height);
      if (run(@"unboxing")) TestStartupUnboxing(value.sizeValue, appearance);
      if (run(@"intro")) TestIntroduction(value.sizeValue, appearance);
      if (run(@"auth")) TestAuth(value.sizeValue, appearance);
      if (run(@"appearance")) { TestAppearance(value.sizeValue, appearance); TestPerSpaceAppearance(value.sizeValue,appearance); TestSpaceSetupContinuity(value.sizeValue,appearance); }
      if (run(@"password")) TestPasswordSetup(value.sizeValue, appearance);
      if (run(@"finishing")) TestFinishing(value.sizeValue, appearance);
      if (run(@"import")) TestImport(value.sizeValue, appearance);
      if (run(@"result")) TestImportResult(value.sizeValue, appearance);
      }
    }
  }
  gNuxCallbackEnv = nullptr; gNuxOnActionRef = nullptr;
  fprintf(stdout, "NUX Settings component checks: %lu checked, %lu failed (all windows unshown)\n", (unsigned long)checks, (unsigned long)failures);
  return failures ? 1 : 0;
} }
