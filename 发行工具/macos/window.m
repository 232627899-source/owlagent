// OwlAgent 自己的窗口（macOS）。网页还是浏览器里那一份，这里只补浏览器原本替它做的事：
// 提示框、选文件、麦克风授权、下载、打印、查找、缩放、通知，以及屏幕顶部的菜单。
// 与网页的约定写在 apps/frontend/src/utils/macShell.ts。
#import "window.h"
#import <UserNotifications/UserNotifications.h>
#import <WebKit/WebKit.h>

static NSString *const kHost = @"127.0.0.1";
static const CGFloat kBar = 52, kTraffic = 82; // 标题栏高、三个圆按钮占的宽，缺省值与 mac-window.css 一致
static const NSEventModifierFlags kCommand = NSEventModifierFlagCommand, kShift = NSEventModifierFlagShift,
                                  kOption = NSEventModifierFlagOption, kControl = NSEventModifierFlagControl;

// 只问启动器认过的本机地址。拒绝跳转，响应再慢也不把退出确认一直拖着。
@interface OwlProbe : NSObject <NSURLSessionDataDelegate>
@property(strong) NSMutableData *body;
@property(copy) void (^done)(NSDictionary *);
@end

@implementation OwlProbe
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request completionHandler:(void (^)(NSURLRequest *))reply {
  (void)session; (void)task; (void)response; (void)request;
  reply(nil);
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveResponse:(NSURLResponse *)response
        completionHandler:(void (^)(NSURLSessionResponseDisposition))reply {
  (void)session;
  BOOL valid = [response isKindOfClass:NSHTTPURLResponse.class] && [(NSHTTPURLResponse *)response statusCode] == 200
               && [response.URL isEqual:task.originalRequest.URL];
  if (valid) self.body = [NSMutableData data];
  reply(valid ? NSURLSessionResponseAllow : NSURLSessionResponseCancel);
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)chunk {
  (void)session;
  if (self.body.length + chunk.length > 1024 * 1024) { self.body = nil; [task cancel]; return; }
  [self.body appendData:chunk];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  (void)session;
  id value = !error && self.body.length ? [NSJSONSerialization JSONObjectWithData:self.body options:0 error:nil] : nil;
  if (![value isKindOfClass:NSDictionary.class] || ![value[@"product"] isEqual:@"OwlAgent"]) value = nil;
  if ([task.originalRequest.URL.path isEqual:@"/api/health"]) {
    // JSON 的 1 和 true 在 NSNumber 上相等。和启动器一样，只接受布尔值 true。
    if (value[@"alive"] != (__bridge id)kCFBooleanTrue) value = nil;
    for (NSString *key in @[ @"busy", @"background" ]) {
      if (value[key] && ![value[key] isKindOfClass:NSNumber.class]) value = nil;
    }
  }
  dispatch_async(dispatch_get_main_queue(), ^{ self.done(value); });
}
@end

void OwlFetch(NSInteger port, NSString *route, void (^done)(NSDictionary *)) {
  if (port < 1 || port > 65535 || ![@[ @"/api/health", @"/api/version" ] containsObject:route]) {
    dispatch_async(dispatch_get_main_queue(), ^{ done(nil); });
    return;
  }
  NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
  config.connectionProxyDictionary = @{}; // 本机地址不走系统代理
  config.timeoutIntervalForRequest = 3;
  config.timeoutIntervalForResource = 3;
  OwlProbe *probe = [OwlProbe new];
  probe.done = done;
  NSURLSession *session = [NSURLSession sessionWithConfiguration:config delegate:probe delegateQueue:nil];
  NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"http://%@:%ld%@", kHost, (long)port, route]];
  [[session dataTaskWithURL:url] resume];
  [session finishTasksAndInvalidate];
}

/// 网页里的通知改由系统来发。WebKit 自己不接这件事，网页申请了也只会得到「不允许」。
static NSString *const kNoticeScript =
  @"(() => {\n"
  @"  const owl = window.webkit.messageHandlers.owlNotice;\n"
  @"  let state = 'default';\n"
  @"  class OwlNotification extends EventTarget {\n"
  @"    constructor(title, options = {}) {\n"
  @"      super();\n"
  @"      this.title = String(title);\n"
  @"      this.body = String(options.body || '');\n"
  @"      if (state === 'granted') owl.postMessage({ title: this.title, body: this.body, silent: !!options.silent });\n"
  @"    }\n"
  @"    close() {}\n"
  @"    static get permission() { return state; }\n"
  @"    static async requestPermission(done) { state = await owl.postMessage({ ask: true }); done?.(state); return state; }\n"
  @"  }\n"
  @"  Object.defineProperty(window, 'Notification', { value: OwlNotification, configurable: true, writable: true });\n"
  @"  owl.postMessage({}).then((now) => { state = now; });\n"
  @"})();";

#pragma mark - 网页控件

@interface OwlWeb : WKWebView
@end

@implementation OwlWeb
/// 前进、后退、重新载入在这里没有用处，从右键菜单里去掉，别的照系统的来。
- (void)willOpenMenu:(NSMenu *)menu withEvent:(NSEvent *)event {
  [super willOpenMenu:menu withEvent:event];
  NSArray *extra = @[ @"WKMenuItemIdentifierGoBack", @"WKMenuItemIdentifierGoForward", @"WKMenuItemIdentifierReload" ];
  for (NSMenuItem *entry in menu.itemArray.copy) if (entry.identifier && [extra containsObject:entry.identifier]) [menu removeItem:entry];
  while (menu.itemArray.firstObject.separatorItem) [menu removeItemAtIndex:0];
}
@end

#pragma mark - 窗口

@interface OwlFrame : NSWindow
@property(strong) WKWebView *web;
@property(strong) NSEvent *press; // 最近一次按下左键。网页的拖动消息晚一步才到，那时要用它来拖
@property BOOL passing;           // 这一下点击正由我们转交给网页
@end

@implementation OwlFrame

/// 空工具栏占着最上面一条，有的系统会把点在那里的鼠标算给它，下面的网页按钮就点不到了。
/// 点到的既不是网页也不是三个圆按钮时，转交给网页。
- (BOOL)coversWeb:(NSEvent *)event {
  NSPoint point = event.locationInWindow;
  if (!self.toolbar || !self.web || self.web.alphaValue < 1 || !self.keyWindow) return NO;
  if (point.y < NSMaxY(self.contentLayoutRect)) return NO;
  if (point.y > NSHeight(self.frame) - 5 || point.x < 5 || point.x > NSWidth(self.frame) - 5) return NO; // 边缘留给系统调大小
  // 圆按钮按位置让开：有的系统在按钮里另放了图层视图，点中的不是按钮本身，只认类型会把关窗口也转给网页。
  for (NSWindowButton kind = NSWindowCloseButton; kind <= NSWindowZoomButton; kind++) {
    NSButton *button = [self standardWindowButton:kind];
    if (button && NSPointInRect(point, NSInsetRect([button convertRect:button.bounds toView:nil], -2, -2))) return NO;
  }
  NSView *hit = [self.contentView.superview hitTest:point];
  return ![hit isDescendantOf:self.contentView] && ![hit isKindOfClass:NSControl.class];
}

- (void)sendEvent:(NSEvent *)event {
  switch (event.type) {
    case NSEventTypeLeftMouseDown:
      self.press = event;
      self.passing = [self coversWeb:event];
      if (!self.passing) break;
      [self makeFirstResponder:self.web];
      [self.web mouseDown:event];
      return;
    case NSEventTypeLeftMouseDragged:
      if (!self.passing) break;
      [self.web mouseDragged:event];
      return;
    case NSEventTypeLeftMouseUp:
      if (!self.passing) break;
      self.passing = NO;
      [self.web mouseUp:event];
      return;
    case NSEventTypeRightMouseDown:
      if (![self coversWeb:event]) break;
      [self.web rightMouseDown:event];
      return;
    default: break;
  }
  [super sendEvent:event];
}

/// 按键先给网页，网页不认的才轮到菜单，所以同一个快捷键不会生效两次。
/// 例外是关窗口、退出、隐藏这几个：在浏览器里网页也拦不住它们，这里同样先给菜单。
- (BOOL)performKeyEquivalent:(NSEvent *)event {
  NSEventModifierFlags flags = event.modifierFlags & (kCommand | kShift | kOption | kControl);
  NSString *key = event.charactersIgnoringModifiers.lowercaseString ?: @"";
  BOOL first = (flags == kCommand && [@[ @"q", @"w", @"h", @"m", @"n" ] containsObject:key])
    || (flags == (kCommand | kOption) && [key isEqual:@"h"])
    || (flags == (kCommand | kControl) && [@[ @"f", @"s" ] containsObject:key]);
  if (first && [NSApp.mainMenu performKeyEquivalent:event]) return YES;
  return [super performKeyEquivalent:event];
}
@end

#pragma mark - 小部件

static NSButton *OwlButton(NSString *title, id target, SEL action) {
  NSButton *button = [NSButton buttonWithTitle:title target:target action:action];
  [button setContentHuggingPriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
  return button;
}

/// 浮在网页上面的一小条，下载提示和查找都用它。
static NSBox *OwlCard(NSArray<NSView *> *views) {
  NSStackView *row = [NSStackView stackViewWithViews:views];
  row.spacing = 8;
  row.translatesAutoresizingMaskIntoConstraints = NO;
  NSBox *card = [NSBox new];
  card.boxType = NSBoxCustom;
  card.titlePosition = NSNoTitle;
  card.cornerRadius = 12;
  card.contentViewMargins = NSZeroSize; // 留了边距的话，边上那一圈点不到按钮
  card.borderColor = NSColor.separatorColor;
  card.fillColor = NSColor.windowBackgroundColor;
  card.translatesAutoresizingMaskIntoConstraints = NO;
  [card.contentView addSubview:row];
  [NSLayoutConstraint activateConstraints:@[
    [row.leadingAnchor constraintEqualToAnchor:card.leadingAnchor constant:14], [row.trailingAnchor constraintEqualToAnchor:card.trailingAnchor constant:-10],
    [row.topAnchor constraintEqualToAnchor:card.topAnchor constant:8], [row.bottomAnchor constraintEqualToAnchor:card.bottomAnchor constant:-8],
  ]];
  return card;
}

/// 取消按钮，按 Esc 也算点了它。
static void OwlCancel(NSAlert *alert) { [alert addButtonWithTitle:@"取消"].keyEquivalent = @"\033"; }

static NSTextField *OwlLabel(CGFloat size, NSFontWeight weight, NSColor *color) {
  NSTextField *label = [NSTextField wrappingLabelWithString:@""];
  label.font = [NSFont systemFontOfSize:size weight:weight];
  label.textColor = color;
  label.alignment = NSTextAlignmentCenter;
  label.preferredMaxLayoutWidth = 460;
  return label;
}

#pragma mark - 主体

@interface OwlWindow () <NSWindowDelegate, NSSearchFieldDelegate, NSMenuItemValidation, WKUIDelegate, WKNavigationDelegate,
                         WKScriptMessageHandler, WKScriptMessageHandlerWithReply, WKDownloadDelegate, UNUserNotificationCenterDelegate>
@property(weak) id<OwlWindowHost> host;
@property(strong) OwlFrame *window;
@property(strong) WKWebView *web;
@property(strong) NSMutableArray<OwlFrame *> *popups; // 预览、原图这些另开的窗口
@property NSInteger port;
@property(copy) NSString *guard;      // 守卫档案，记着后台的进程号
@property NSInteger loadedPid;        // 上次核对版本时的后台进程号，0 是这一页还没核对过
@property NSUInteger pageGeneration;  // 只处理这次载入发出的探测
@property(copy) NSString *loadedBuild; // 现在这一页是哪一版后台给的（编译时刻）
@property BOOL loaded;
@property BOOL loading;
@property BOOL fullscreen;
@property(copy) NSString *pending;    // 点了菜单、网页还没准备好的命令
@property(strong) NSMutableArray<NSDate *> *crashes;
@property(strong) NSMapTable<WKDownload *, NSURL *> *downloads;

@property(strong) NSView *splash;     // 启动画面
@property(strong) NSProgressIndicator *spinner;
@property(strong) NSTextField *splashTitle;
@property(strong) NSTextField *splashDetail;
@property(strong) NSStackView *splashButtons;
@property(strong) NSButton *splashRetry;

@property(strong) NSBox *noticeCard;  // 下载提示
@property(strong) NSTextField *noticeText;
@property(strong) NSButton *noticeButton;
@property(strong) NSURL *noticeFile;

@property(strong) NSBox *findCard;    // 查找
@property(strong) NSSearchField *findField;
@property(strong) NSTextField *findNote;
@property(weak) WKWebView *findWeb;
@end

@implementation OwlWindow

- (instancetype)initWithHost:(id<OwlWindowHost>)host {
  if (!(self = [super init])) return nil;
  self.host = host;
  self.popups = [NSMutableArray new];
  self.crashes = [NSMutableArray new];
  self.downloads = [NSMapTable strongToStrongObjectsMapTable];
  NSWindow.allowsAutomaticWindowTabbing = NO;
  UNUserNotificationCenter.currentNotificationCenter.delegate = self;
  [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(windowClosed:) name:NSWindowWillCloseNotification object:nil];
  [self buildMenu];
  return self;
}

- (NSURL *)base { return [NSURL URLWithString:[NSString stringWithFormat:@"http://%@:%ld/", kHost, (long)self.port]]; }

/// 是不是自己这个后台的地址。窗口里只许停在这种地址上，别的一律交给默认浏览器。
- (BOOL)local:(NSURL *)url {
  return self.port && [url.scheme.lowercaseString isEqual:@"http"] && [url.host isEqual:kHost] && (url.port ? url.port.integerValue : 80) == self.port;
}

/// 网页自己生成的临时文件，地址形如 blob:http://127.0.0.1:端口/…
- (BOOL)localBlob:(NSURL *)url {
  return self.port && [url.scheme.lowercaseString isEqual:@"blob"] && [url.absoluteString hasPrefix:[@"blob:" stringByAppendingString:[self base].absoluteString]];
}

- (BOOL)ownOrigin:(WKSecurityOrigin *)origin {
  return self.port && [origin.protocol isEqual:@"http"] && [origin.host isEqual:kHost] && (origin.port ?: 80) == self.port;
}

- (BOOL)trusted:(WKFrameInfo *)frame { return frame.mainFrame && [self ownOrigin:frame.securityOrigin]; }

#pragma mark 打开和关闭

- (BOOL)visible { return self.window.visible || self.window.miniaturized; }
- (BOOL)waiting { return self.visible && !self.loaded; }

- (void)show {
  if (!self.window) [self build];
  if (NSApp.hidden) [NSApp unhideWithoutActivation];
  BOOL docked = NSApp.activationPolicy == NSApplicationActivationPolicyRegular;
  NSApp.activationPolicy = NSApplicationActivationPolicyRegular; // 开着窗口才在程序坞里
  if (self.window.miniaturized) [self.window deminiaturize:nil];
  [self.window makeKeyAndOrderFront:nil];
  BOOL full = (self.window.styleMask & NSWindowStyleMaskFullScreen) != 0;
  if (full != self.fullscreen) [self setFull:full]; // 全屏时直接关掉的，系统不一定通知已经退出全屏
  if (!self.loaded && self.splash.hidden) [self splash:@"正在启动…" detail:@"" failed:NO]; // 窗口关着时网页进程没了，别露出一片空白
  [NSApp activate];
  // 刚进程序坞的那一刻激活，顶部菜单有时不出来，过一拍再激活一次。
  if (!docked) dispatch_async(dispatch_get_main_queue(), ^{ if (self.window.visible && !NSApp.hidden) [NSApp activate]; });
  [self watch:nil];
}

- (void)closeAll {
  for (NSWindow *window in [self.popups arrayByAddingObjectsFromArray:self.window ? @[ self.window ] : @[]]) {
    if (window.attachedSheet) [window endSheet:window.attachedSheet returnCode:NSModalResponseCancel];
    [window close];
  }
}

/// 主窗口关了只是收起来，网页留着，再打开还是原来的样子。最后一个窗口关掉时从程序坞退下，只剩菜单栏图标。
- (void)windowClosed:(NSNotification *)note {
  NSWindow *window = note.object;
  if (window == self.window) {
    // 看不见窗口就不该还在出声、还开着麦克风。正在录屏的例外：用户常把窗口关掉让出屏幕，
    // 这时停掉摄像头，录制会提前结束；停掉麦克风，后半段就没有声音。网页录制时会登记「有没保存的改动」。
    [self.web evaluateJavaScript:@"window.speechSynthesis && speechSynthesis.cancel();"
                                 @"document.querySelectorAll('video, audio').forEach((media) => { if (!media.srcObject) media.pause(); });" completionHandler:nil];
    [self unsaved:^(BOOL unsaved) {
      if (unsaved || self.window.visible) return;
      [self.web pauseAllMediaPlaybackWithCompletionHandler:nil];
      [self.web setMicrophoneCaptureState:WKMediaCaptureStateNone completionHandler:nil];
      [self.web setCameraCaptureState:WKMediaCaptureStateNone completionHandler:nil];
    } ifUnavailable:NO]; // 关闭窗口时，读取失败仍要释放摄像头和麦克风
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    [self.popups removeObjectIdenticalTo:(OwlFrame *)window];
    if (NSApp.activationPolicy != NSApplicationActivationPolicyRegular) return;
    for (NSWindow *other in NSApp.windows) if ((other.styleMask & NSWindowStyleMaskTitled) && (other.visible || other.miniaturized)) return;
    if (NSApp.active) [NSApp hide:nil]; // 键盘交还给上一个程序
    NSApp.activationPolicy = NSApplicationActivationPolicyAccessory;
  });
}

- (NSToolbar *)emptyToolbar {
  NSToolbar *bar = [[NSToolbar alloc] initWithIdentifier:@"OwlAgentBar"];
  bar.allowsUserCustomization = NO;
  bar.displayMode = NSToolbarDisplayModeIconOnly;
  if (@available(macOS 15.0, *)) bar.allowsDisplayModeCustomization = NO;
  return bar;
}

- (void)build {
  NSSize screen = NSScreen.mainScreen.visibleFrame.size;
  NSRect frame = NSMakeRect(0, 0, MIN(1280, screen.width), MIN(820, screen.height));
  OwlFrame *window = [[OwlFrame alloc] initWithContentRect:frame
    styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView
    backing:NSBackingStoreBuffered defer:YES];
  window.title = @"OwlAgent";
  window.titleVisibility = NSWindowTitleHidden;
  window.titlebarAppearsTransparent = YES;
  window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
  window.toolbarStyle = NSWindowToolbarStyleUnified;
  window.toolbar = [self emptyToolbar]; // 有它在，标题栏才是 52 高，三个圆按钮在里面居中
  window.minSize = NSMakeSize(900, 600);
  window.releasedWhenClosed = NO;
  window.restorable = NO;
  window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
  window.delegate = self;
  self.window = window;

  NSView *content = window.contentView;
  NSVisualEffectView *material = [[NSVisualEffectView alloc] initWithFrame:content.bounds];
  material.material = NSVisualEffectMaterialSidebar;
  material.blendingMode = NSVisualEffectBlendingModeBehindWindow;
  material.state = NSVisualEffectStateFollowsWindowActiveState;
  material.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  [content addSubview:material];

  WKWebViewConfiguration *config = [WKWebViewConfiguration new];
  config.applicationNameForUserAgent = [@"OwlAgentMac/" stringByAppendingString:NSBundle.mainBundle.infoDictionary[@"CFBundleShortVersionString"] ?: @"0"];
  config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone; // 朗读是回复写完后自己开始的，没有点击
  config.preferences.elementFullscreenEnabled = YES;
  config.preferences.javaScriptCanOpenWindowsAutomatically = YES;
  config.preferences.tabFocusesLinks = YES;
  config.preferences.inactiveSchedulingPolicy = WKInactiveSchedulingPolicyNone;
  WKUserContentController *scripts = config.userContentController;
  [scripts addScriptMessageHandler:self name:@"owl"];
  [scripts addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"owlNotice"];
  [scripts addUserScript:[[WKUserScript alloc] initWithSource:kNoticeScript injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
  self.web = window.web = [self webWith:config frame:content.bounds];
  // 网页底色透明，侧栏才能透出后面的系统材质。这个开关没有公开的写法；哪天没了就是不透明，别的照常。
  @try { [self.web setValue:@NO forKey:@"drawsBackground"]; } @catch (NSException *missing) { (void)missing; }
  self.web.underPageBackgroundColor = NSColor.clearColor;
  self.web.pageZoom = [self savedZoom];
  self.web.alphaValue = 0; // 不用 hidden：那样网页会以为自己在后台，不肯干活
  [content addSubview:self.web];

  [self buildSplashIn:content];
  [self splash:@"正在启动…" detail:@"" failed:NO];
  [self applyTheme:[NSUserDefaults.standardUserDefaults stringForKey:@"theme"]];
  if (![window setFrameUsingName:@"OwlAgentMain"]) [window center];
  window.frameAutosaveName = @"OwlAgentMain";
  NSTimer *timer = [NSTimer scheduledTimerWithTimeInterval:20 target:self selector:@selector(watch:) userInfo:nil repeats:YES];
  timer.tolerance = 5;
}

- (WKWebView *)webWith:(WKWebViewConfiguration *)config frame:(NSRect)frame {
  OwlWeb *web = [[OwlWeb alloc] initWithFrame:frame configuration:config];
  web.UIDelegate = self;
  web.navigationDelegate = self;
  web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  web.inspectable = [NSProcessInfo.processInfo.environment[@"OWLAGENT_DEVTOOLS"] isEqual:@"1"];
  return web;
}

- (void)applyTheme:(NSString *)value {
  // 没选过就是浅色，与网页的默认一致。只有选了「跟随系统」才交给系统定。
  NSAppearanceName name = [value isEqual:@"dark"] ? NSAppearanceNameDarkAqua : [value isEqual:@"auto"] ? nil : NSAppearanceNameAqua;
  NSAppearance *look = name ? [NSAppearance appearanceNamed:name] : nil; // 空的就是跟随系统
  self.window.appearance = look;
  for (NSWindow *popup in self.popups) popup.appearance = look;
}

#pragma mark 全屏、标题栏尺寸

- (void)setFull:(BOOL)full {
  self.fullscreen = full;
  [self syncPage];
}
/// 全屏时空工具栏跟着顶部菜单一起收起，网页顶上才不会多出一条空白。
/// 不能进全屏时拆掉、退出时再装：全屏里装上的，系统当它是藏着的，退出后标题栏会矮一截，圆按钮偏高。
- (NSApplicationPresentationOptions)window:(NSWindow *)window willUseFullScreenPresentationOptions:(NSApplicationPresentationOptions)proposed {
  (void)window;
  if (!(proposed & NSApplicationPresentationAutoHideMenuBar)) return proposed; // 系统规定两样要一起收，单收工具栏会报错退出
  return proposed | NSApplicationPresentationAutoHideToolbar;
}
- (void)windowWillEnterFullScreen:(NSNotification *)note { (void)note; [self setFull:YES]; }
- (void)windowWillExitFullScreen:(NSNotification *)note { (void)note; [self setFull:NO]; }
- (void)windowDidFailToEnterFullScreen:(NSWindow *)window { (void)window; [self setFull:NO]; }
- (void)windowDidFailToExitFullScreen:(NSWindow *)window { (void)window; [self setFull:YES]; }
- (void)windowDidExitFullScreen:(NSNotification *)note { (void)note; [self syncPage]; }

/// 把是不是全屏、标题栏实际多高、圆按钮占多宽告诉网页。
/// 尺寸现量：各版系统略有出入；网页放大缩小后，圆按钮不跟着变，要按倍数折算回去。
- (void)syncPage {
  if (!self.web.URL) return;
  CGFloat bar = NSHeight(self.window.frame) - NSMaxY(self.window.contentLayoutRect), traffic = kTraffic;
  if (self.fullscreen || bar < 40 || bar > 80) bar = kBar;
  NSButton *last = [self.window standardWindowButton:NSWindowZoomButton];
  if (last && !self.fullscreen) traffic = MAX(kTraffic, ceil(NSMaxX([last convertRect:last.bounds toView:nil])) + 10);
  CGFloat zoom = self.web.pageZoom ?: 1;
  [self.web callAsyncJavaScript:@"const root = document.documentElement;"
                                @"root.toggleAttribute('data-fullscreen', full);"
                                @"root.style.setProperty('--titlebar', bar + 'px');"
                                @"root.style.setProperty('--traffic', traffic + 'px');"
                      arguments:@{ @"full" : @(self.fullscreen), @"bar" : @(bar / zoom), @"traffic" : @(traffic / zoom) }
                        inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
}

#pragma mark 启动画面

- (void)buildSplashIn:(NSView *)content {
  NSImageView *icon = [NSImageView imageViewWithImage:NSApp.applicationIconImage];
  [icon.widthAnchor constraintEqualToConstant:72].active = YES;
  [icon.heightAnchor constraintEqualToConstant:72].active = YES;
  self.spinner = [NSProgressIndicator new];
  self.spinner.style = NSProgressIndicatorStyleSpinning;
  self.spinner.controlSize = NSControlSizeSmall;
  self.spinner.displayedWhenStopped = NO;
  self.splashTitle = OwlLabel(15, NSFontWeightMedium, NSColor.labelColor);
  self.splashDetail = OwlLabel(13, NSFontWeightRegular, NSColor.secondaryLabelColor);
  self.splashDetail.selectable = YES; // 出错原因常要复制给别人看
  self.splashRetry = OwlButton(@"重试", self, @selector(retry:));
  self.splashButtons = [NSStackView stackViewWithViews:@[ OwlButton(@"打开日志文件夹", self.host, @selector(openLogs:)), self.splashRetry ]];
  self.splashButtons.spacing = 10;

  NSStackView *stack = [NSStackView stackViewWithViews:@[ icon, self.splashTitle, self.spinner, self.splashDetail, self.splashButtons ]];
  stack.orientation = NSUserInterfaceLayoutOrientationVertical;
  stack.spacing = 12;
  [stack setCustomSpacing:18 afterView:self.splashDetail];
  stack.translatesAutoresizingMaskIntoConstraints = NO;
  self.splash = [[NSView alloc] initWithFrame:content.bounds];
  self.splash.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  [self.splash addSubview:stack];
  [content addSubview:self.splash];
  [NSLayoutConstraint activateConstraints:@[
    [stack.centerXAnchor constraintEqualToAnchor:self.splash.centerXAnchor], [stack.centerYAnchor constraintEqualToAnchor:self.splash.centerYAnchor],
    [stack.widthAnchor constraintLessThanOrEqualToConstant:480],
  ]];
}

- (void)splash:(NSString *)title detail:(NSString *)detail failed:(BOOL)failed {
  [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(explainWait) object:nil];
  self.splash.hidden = NO;
  self.web.alphaValue = 0;
  self.splashTitle.stringValue = title;
  self.splashDetail.stringValue = detail ?: @"";
  self.splashDetail.hidden = !detail.length;
  self.splashButtons.hidden = !failed;
  self.splashRetry.keyEquivalent = failed ? @"\r" : @""; // 只在看得见时才占用回车
  if (failed) {
    self.pending = nil; // 没打开成，点过的菜单命令就作罢，免得过很久网页好了突然弹出设置
    [self.spinner stopAnimation:nil];
    return;
  }
  [self.spinner startAnimation:nil];
  [self performSelector:@selector(explainWait) withObject:nil afterDelay:6];
}

- (void)explainWait {
  self.splashDetail.hidden = NO;
  self.splashDetail.stringValue = @"第一次打开时，系统要检查程序文件，可能要等几十秒。";
}

- (void)retry:(id)sender {
  (void)sender;
  [self.crashes removeAllObjects];
  [self splash:@"正在启动…" detail:@"" failed:NO];
  [self.host startService];
}

#pragma mark 后台的状态

// 展开菜单和定时检查都会报告后台已就绪。网页连续退出后，只有「重试」可以解除暂停。
- (BOOL)reloadPaused { return self.crashes.count >= 3; }

- (void)serviceStarting:(NSString *)title {
  if (self.window && !self.loaded && !self.reloadPaused) [self splash:title detail:@"" failed:NO];
}

- (BOOL)serviceFailed:(NSString *)title reason:(NSString *)reason {
  if (!self.waiting || self.reloadPaused) return NO;
  [self splash:title detail:reason failed:YES];
  return YES;
}

- (void)serviceReady:(NSInteger)port data:(NSString *)data {
  BOOL changed = self.port && self.port != port;
  self.port = port;
  self.guard = [data stringByAppendingPathComponent:@"backend-guard.json"];
  if (!self.visible || self.reloadPaused) return;
  // 首屏还在等旧端口时，新服务已经换了地址，直接从新端口打开。
  if ((changed && !self.loaded) || (!self.web.loading && (!self.loaded || ![self local:self.web.URL]))) [self load];
  else [self watch:nil];
}

- (void)load {
  self.pageGeneration++;
  self.loading = YES;
  [self.web loadRequest:[NSURLRequest requestWithURL:[self base] cachePolicy:NSURLRequestUseProtocolCachePolicy timeoutInterval:30]];
}

/// 重新载入这一页。还没有载入成功过、或者后台换了端口，刷新旧地址没有用，从首页重新打开。
- (void)again {
  if (![self local:self.web.backForwardList.currentItem.URL]) { [self load]; return; }
  self.pageGeneration++;
  self.loading = YES;
  [self.web reload];
}

/// 网页没有打开。后台应答正常的话，多半是网络代理的缘故：WebKit 跟着系统的代理走，本机地址也会交给代理。
- (void)pageFailed:(NSString *)reason {
  if (self.reloadPaused) return;
  self.loading = NO;
  if (self.loaded) return; // 旧页面还在，后台连不上由网页自己的横幅说明
  [self splash:@"网页没有打开" detail:reason failed:YES];
  NSInteger port = self.port;
  OwlFetch(port, @"/api/health", ^(NSDictionary *health) {
    if (!health || port != self.port || self.splash.hidden || self.splashButtons.hidden || ![self.splashDetail.stringValue isEqual:reason]) return;
    self.splashDetail.stringValue = [reason stringByAppendingString:@"\n\n后台运行正常。如果这台电脑设了网络代理，请到「系统设置」的网络代理里，把 127.0.0.1 加进不走代理的主机，再点「重试」。"];
  });
}

- (NSInteger)servicePid {
  NSData *data = self.guard ? [NSData dataWithContentsOfFile:self.guard] : nil;
  id value = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
  id pid = [value isKindOfClass:NSDictionary.class] ? value[@"pid"] : nil;
  return [pid isKindOfClass:NSNumber.class] ? [pid integerValue] : 0;
}

/// 后台换成了新版，就重新载入网页。平时只读一个小文件，进程号变了才去问后台是哪一版。
/// 只是重启过、版本没变的不动它，网页自己会接上。多数面板里没保存的内容没有登记，一重新载入就没了。
- (void)watch:(NSTimer *)timer {
  (void)timer;
  if (!self.loaded || (self.loadedBuild && !self.window.visible)) return;
  NSInteger pid = [self servicePid];
  if (!pid || pid == self.loadedPid) return;
  NSInteger port = self.port;
  NSUInteger page = self.pageGeneration;
  BOOL (^current)(void) = ^BOOL {
    return self.loaded && page == self.pageGeneration && port == self.port && pid == [self servicePid];
  };
  OwlFetch(port, @"/api/version", ^(NSDictionary *info) {
    NSString *build = [info[@"buildAt"] isKindOfClass:NSString.class] ? info[@"buildAt"] : nil;
    if (!build.length || !current()) return; // 还没起来，或者后台已再次重启
    if (!self.loadedBuild || [build isEqual:self.loadedBuild]) {
      self.loadedBuild = build;
      self.loadedPid = pid;
      return;
    }
    [self unsaved:^(BOOL unsaved) {
      // 有没保存的改动、正在打字，都等下一次再说。
      BOOL typing = CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateCombinedSessionState, kCGEventKeyDown) < 5;
      if (!unsaved && current() && self.window.visible && !(typing && self.window.keyWindow) && !self.web.loading) [self again];
    } ifUnavailable:YES]; // 页面未响应时不能替用户刷新，等下次核对
  });
}

- (void)unsaved:(void (^)(BOOL))reply {
  [self unsaved:reply ifUnavailable:YES];
}

- (void)unsaved:(void (^)(BOOL))reply ifUnavailable:(BOOL)fallback {
  if (!self.loaded) { reply(NO); return; }
  __block BOOL answered = NO;
  void (^once)(BOOL) = ^(BOOL value) {
    if (answered) return;
    answered = YES;
    reply(value);
  };
  // 网页在「离开会丢东西」时才挂这个钩子，见 utils/unloadGuard.ts。
  [self.web evaluateJavaScript:@"typeof window.onbeforeunload === 'function'" completionHandler:^(id value, NSError *error) {
    once(error || ![value isKindOfClass:NSNumber.class] ? fallback : [value boolValue]);
  }];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ once(fallback); });
}

#pragma mark 载入网页

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
  (void)navigation;
  if (webView != self.web) return;
  self.pageGeneration++;
  self.loadedPid = 0; // 换了一页，载完重新核对是哪一版
  self.loadedBuild = nil;
  [self syncPage];
  // 平时等网页载完再显示。有个别资源一直载不完时，也不能让人一直看着启动画面。
  NSUInteger page = self.pageGeneration;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5LL * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [self revealIfWaitingFor:page]; });
}

- (void)revealIfWaitingFor:(NSUInteger)page {
  if (self.loading && page == self.pageGeneration) [self reveal];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
  (void)navigation;
  if (webView == self.web) { [self reveal]; return; }
  NSString *name = webView.URL.lastPathComponent;
  webView.window.title = webView.title.length ? webView.title : name.length ? name : @"OwlAgent";
}

- (void)reveal {
  if (self.reloadPaused) return; // 旧页面迟到的导航回调不能盖住重试按钮
  BOOL first = !self.loaded;
  self.loaded = YES;
  self.loading = NO;
  [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(explainWait) object:nil];
  [self.spinner stopAnimation:nil];
  self.splash.hidden = YES;
  self.splashRetry.keyEquivalent = @"";
  self.web.alphaValue = 1;
  if (first) [self.window makeFirstResponder:self.web];
  [self watch:nil];
  [self syncPage];
  [self flush:0];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
  (void)navigation;
  // 转成下载、转交给浏览器，在 WebKit 看来都是「被中断」，不是出错。
  if (error.code == NSURLErrorCancelled || ([error.domain isEqual:@"WebKitErrorDomain"] && error.code == 102)) return;
  if (webView != self.web) { webView.window.title = @"没能打开"; return; }
  [self pageFailed:error.localizedDescription ?: @""];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
  (void)navigation; (void)error;
  if (webView == self.web) [self reveal]; // 主体已经到了，只是有的资源没载完
}

/// 网页进程崩溃：马上重新载入。一分钟里崩了三次就停下来，让人看到原因，别一直闪。
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
  if (webView != self.web) { webView.window.title = @"这一页出错了，请关掉重新打开"; return; }
  if (self.reloadPaused) return;
  NSDate *recent = [NSDate dateWithTimeIntervalSinceNow:-60];
  [self.crashes filterUsingPredicate:[NSPredicate predicateWithBlock:^BOOL(NSDate *at, NSDictionary *bindings) {
    (void)bindings;
    return [at compare:recent] == NSOrderedDescending;
  }]];
  [self.crashes addObject:NSDate.date];
  self.pageGeneration++; // 旧网页的探测和延迟显示都已作废
  self.loaded = self.loading = NO; // 旧页面已经没了，不能再当它还在，否则重新载入失败时会一直空白
  if (!self.reloadPaused) {
    if (self.visible) [self again]; // 窗口关着就先不载，省下内存，打开时会重新载入
    return;
  }
  [self splash:@"网页接连出错，已暂停自动重新载入" detail:@"请点「重试」。如果仍然打不开，请在菜单栏图标里选「在浏览器中打开」。" failed:YES];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
  if (action.shouldPerformDownload) { decide(WKNavigationActionPolicyDownload); return; }
  // 没有目标框架的是要开新窗口，在 createWebView 里判断；页内嵌的框架照常。
  if (!action.targetFrame.mainFrame) { decide(WKNavigationActionPolicyAllow); return; }
  NSURL *url = action.request.URL;
  BOOL main = webView == self.web;
  // 主窗口没有后退按钮，直接指向文件的链接不能把整个界面换掉，另开一个窗口看。
  if (main && [self local:url] && [url.path hasPrefix:@"/api/"]) {
    decide(WKNavigationActionPolicyCancel);
    [[self popupWith:[self.web.configuration copy] size:NSZeroSize] loadRequest:action.request];
    return;
  }
  if ([self local:url] || (!main && ([self localBlob:url] || [url.absoluteString isEqual:@"about:blank"]))) { decide(WKNavigationActionPolicyAllow); return; }
  decide(WKNavigationActionPolicyCancel);
  [self openOutside:url];
  [self closeIfEmpty:webView];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationResponse:(WKNavigationResponse *)response decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
  NSHTTPURLResponse *http = [response.response isKindOfClass:NSHTTPURLResponse.class] ? (NSHTTPURLResponse *)response.response : nil;
  if (webView == self.web && response.forMainFrame && http.statusCode >= 400) { // 多半是代理回的出错页，不能让它顶掉整个界面
    decide(WKNavigationResponsePolicyCancel);
    [self pageFailed:[NSString stringWithFormat:@"打开网页时收到了错误代码 %ld。", (long)http.statusCode]];
    return;
  }
  NSString *how = [http valueForHTTPHeaderField:@"Content-Disposition"].lowercaseString ?: @"";
  BOOL attachment = [[how stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet] hasPrefix:@"attachment"];
  decide(attachment || !response.canShowMIMEType ? WKNavigationResponsePolicyDownload : WKNavigationResponsePolicyAllow);
}

- (void)openOutside:(NSURL *)url {
  NSString *scheme = url.scheme.lowercaseString ?: @"";
  if ([@[ @"http", @"https", @"mailto", @"tel" ] containsObject:scheme]) { [NSWorkspace.sharedWorkspace openURL:url]; return; }
  if ([@[ @"", @"file", @"javascript", @"data", @"blob", @"about" ] containsObject:scheme]) return;
  // 其余的会打开别的程序，和浏览器一样先问一句。
  NSAlert *alert = [NSAlert new];
  alert.messageText = @"要打开别的程序吗？";
  alert.informativeText = [NSString stringWithFormat:@"网页里的链接想打开：%@", url.absoluteString.length > 200 ? [url.absoluteString substringToIndex:200] : url.absoluteString];
  [alert addButtonWithTitle:@"打开"];
  OwlCancel(alert);
  [self ask:alert in:self.web then:^(NSModalResponse choice) {
    if (choice == NSAlertFirstButtonReturn) [NSWorkspace.sharedWorkspace openURL:url];
  }];
}

#pragma mark 另开的窗口

- (WKWebView *)popupWith:(WKWebViewConfiguration *)config size:(NSSize)size {
  config.applicationNameForUserAgent = nil; // 这种窗口有普通标题栏，网页不用按主窗口的样子让位置
  if (size.width < 300 || size.height < 200) size = NSMakeSize(1000, 760);
  OwlFrame *window = [[OwlFrame alloc] initWithContentRect:NSMakeRect(0, 0, size.width, size.height)
    styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
    backing:NSBackingStoreBuffered defer:YES];
  window.releasedWhenClosed = NO;
  window.restorable = NO;
  window.title = @"OwlAgent";
  window.appearance = self.window.appearance;
  window.web = [self webWith:config frame:window.contentView.bounds];
  window.web.allowsMagnification = YES; // 看原图、看文档时可以双指放大
  [window.contentView addSubview:window.web];
  [window center];
  if (self.window.visible) [window cascadeTopLeftFromPoint:NSMakePoint(NSMinX(self.window.frame) + 40, NSMaxY(self.window.frame) - 40)];
  [self.popups addObject:window];
  NSApp.activationPolicy = NSApplicationActivationPolicyRegular;
  [window makeKeyAndOrderFront:nil];
  return window.web;
}

/// 新窗口里的内容转成了下载、或者交给了浏览器，剩下的空窗口就关掉。
- (void)closeIfEmpty:(WKWebView *)webView {
  if (webView != self.web && !webView.backForwardList.currentItem) [webView.window close];
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)config forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
  (void)webView;
  NSURL *url = action.request.URL;
  BOOL blank = !url.absoluteString.length || [url.absoluteString isEqual:@"about:blank"];
  if (blank || [self local:url] || [self localBlob:url]) return [self popupWith:config size:NSMakeSize(features.width.doubleValue, features.height.doubleValue)];
  [self openOutside:url];
  return nil;
}

- (void)webViewDidClose:(WKWebView *)webView {
  if (webView != self.web) [webView.window close];
}

#pragma mark 网页发来的消息

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
  (void)controller;
  if (message.webView != self.web || ![self trusted:message.frameInfo] || ![message.body isKindOfClass:NSDictionary.class]) return;
  NSDictionary *body = message.body;
  NSString *type = body[@"type"];
  if ([type isEqual:@"theme"]) {
    if (![@[ @"auto", @"dark", @"light" ] containsObject:body[@"value"] ?: @""]) return;
    [NSUserDefaults.standardUserDefaults setObject:body[@"value"] forKey:@"theme"]; // 下次启动画面就用对的深浅色
    [self applyTheme:body[@"value"]];
  } else if ([type isEqual:@"drag"]) {
    // 消息到的时候手可能已经松开了，那就不拖。
    if ((NSEvent.pressedMouseButtons & 1) && self.window.press && !self.fullscreen) [self.window performWindowDragWithEvent:self.window.press];
  } else if ([type isEqual:@"zoom"]) {
    NSString *action = [NSUserDefaults.standardUserDefaults stringForKey:@"AppleActionOnDoubleClick"];
    if (self.fullscreen || [action isEqual:@"None"]) return;
    if ([action isEqual:@"Minimize"]) [self.window performMiniaturize:nil];
    else [self.window performZoom:nil];
  } else if ([type isEqual:@"browser"]) {
    NSURL *url = [body[@"path"] isKindOfClass:NSString.class] ? [NSURL URLWithString:body[@"path"] relativeToURL:[self base]].absoluteURL : nil;
    [NSWorkspace.sharedWorkspace openURL:[self local:url] ? url : [self base]];
  }
}

/// 通知：没有内容的是来问现在允不允许，带 ask 的是申请，带标题的是发一条。
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message replyHandler:(void (^)(id, NSString *))reply {
  (void)controller;
  if (![self trusted:message.frameInfo] || ![message.body isKindOfClass:NSDictionary.class]) { reply(@"denied", nil); return; }
  NSDictionary *body = message.body;
  UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
  void (^answer)(NSString *) = ^(NSString *state) { dispatch_async(dispatch_get_main_queue(), ^{ reply(state, nil); }); };
  if ([body[@"title"] isKindOfClass:NSString.class]) {
    UNMutableNotificationContent *content = [UNMutableNotificationContent new];
    content.title = body[@"title"];
    content.body = [body[@"body"] isKindOfClass:NSString.class] ? body[@"body"] : @"";
    if (![body[@"silent"] isEqual:@YES]) content.sound = UNNotificationSound.defaultSound;
    [center addNotificationRequest:[UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString content:content trigger:nil] withCompletionHandler:nil];
    answer(@"granted");
  } else if ([body[@"ask"] isEqual:@YES]) {
    [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound completionHandler:^(BOOL granted, NSError *error) {
      (void)error;
      answer(granted ? @"granted" : @"denied");
    }];
  } else {
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
      UNAuthorizationStatus status = settings.authorizationStatus;
      answer(status == UNAuthorizationStatusNotDetermined ? @"default" : status == UNAuthorizationStatusDenied ? @"denied" : @"granted");
    }];
  }
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center willPresentNotification:(UNNotification *)notification withCompletionHandler:(void (^)(UNNotificationPresentationOptions))done {
  (void)center; (void)notification;
  done(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center didReceiveNotificationResponse:(UNNotificationResponse *)response withCompletionHandler:(void (^)(void))done {
  (void)center; (void)response;
  dispatch_async(dispatch_get_main_queue(), ^{ [self.host openPage:nil]; });
  done();
}

#pragma mark 提示框、选文件、授权、打印

/// 在网页所在的窗口上问。窗口没开着时没人能回答，按取消算，别让网页一直卡着。
- (void)ask:(NSAlert *)alert in:(WKWebView *)web then:(void (^)(NSModalResponse))done {
  if (!web.window.visible) { done(NSModalResponseCancel); return; }
  alert.window.preventsApplicationTerminationWhenModal = NO; // 网页的提示框开着时，照样能退出，也不拦着关机
  [alert beginSheetModalForWindow:web.window completionHandler:done];
}

/// 第一行当标题，其余放在下面。只有一行又很长时，整段放在下面。
- (NSAlert *)alertFor:(NSString *)message {
  NSAlert *alert = [NSAlert new];
  NSRange line = [message rangeOfString:@"\n"];
  NSString *head = line.location == NSNotFound ? message : [message substringToIndex:line.location];
  if (head.length > 60 || !head.length) {
    alert.messageText = @"OwlAgent";
    alert.informativeText = message ?: @"";
  } else {
    alert.messageText = head;
    alert.informativeText = line.location == NSNotFound ? @"" : [[message substringFromIndex:line.location] stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet];
  }
  [alert addButtonWithTitle:@"好"];
  return alert;
}

- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))done {
  (void)frame;
  [self ask:[self alertFor:message] in:webView then:^(NSModalResponse choice) { (void)choice; done(); }];
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))done {
  (void)frame;
  NSAlert *alert = [self alertFor:message];
  OwlCancel(alert);
  [self ask:alert in:webView then:^(NSModalResponse choice) { done(choice == NSAlertFirstButtonReturn); }];
}

- (void)webView:(WKWebView *)webView runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt defaultText:(NSString *)text initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSString *))done {
  (void)frame;
  NSAlert *alert = [self alertFor:prompt];
  OwlCancel(alert);
  NSTextField *field = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 280, 24)];
  field.stringValue = text ?: @"";
  alert.accessoryView = field;
  alert.window.initialFirstResponder = field;
  [self ask:alert in:webView then:^(NSModalResponse choice) { done(choice == NSAlertFirstButtonReturn ? field.stringValue : nil); }];
}

/// 网页说离开会丢东西时先问。这个和下面几个以下划线开头的，是 WebKit 会来问、但没写进公开文档的方法；
/// 哪版系统不来问了，就按 WebKit 自己的缺省办，不会出错。
- (void)_webView:(WKWebView *)webView runBeforeUnloadConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))done {
  (void)message; (void)frame;
  NSAlert *alert = [NSAlert new];
  alert.messageText = @"要重新载入吗？";
  alert.informativeText = @"页面里还有没保存的改动，重新载入就没了。";
  [alert addButtonWithTitle:@"留在这里"];
  [alert addButtonWithTitle:@"重新载入"].hasDestructiveAction = YES;
  [self ask:alert in:webView then:^(NSModalResponse choice) { done(choice == NSAlertSecondButtonReturn); }];
}

- (void)webView:(WKWebView *)webView runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))done {
  (void)frame;
  NSOpenPanel *panel = NSOpenPanel.openPanel;
  panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
  panel.canChooseDirectories = parameters.allowsDirectories; // 网页要的是整个文件夹
  panel.canChooseFiles = !parameters.allowsDirectories;
  panel.message = parameters.allowsDirectories ? @"选择文件夹" : @"选择文件";
  if (!webView.window.visible) { done(nil); return; }
  [panel beginSheetModalForWindow:webView.window completionHandler:^(NSModalResponse choice) { done(choice == NSModalResponseOK ? panel.URLs : nil); }];
}

/// 麦克风、摄像头只给本机这一页。系统自己还会再问用户一次。
- (void)webView:(WKWebView *)webView requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin initiatedByFrame:(WKFrameInfo *)frame type:(WKMediaCaptureType)type decisionHandler:(void (^)(WKPermissionDecision))decide {
  (void)webView; (void)type;
  decide([self trusted:frame] && [self ownOrigin:origin] ? WKPermissionDecisionGrant : WKPermissionDecisionDeny);
}

/// 录屏：1 是请系统弹出选择屏幕或窗口的面板，0 是不允许。
- (void)_webView:(WKWebView *)webView requestDisplayCapturePermissionForOrigin:(WKSecurityOrigin *)origin initiatedByFrame:(WKFrameInfo *)frame withSystemAudio:(BOOL)audio decisionHandler:(void (^)(NSInteger))decide {
  (void)webView; (void)audio;
  decide([self trusted:frame] && [self ownOrigin:origin] ? 1 : 0);
}

- (void)printWeb:(WKWebView *)web {
  if (!web.window.visible) return;
  NSPrintOperation *job = [web printOperationWithPrintInfo:[NSPrintInfo.sharedPrintInfo copy]];
  job.view.frame = web.bounds; // 不给尺寸会印出空白页
  [job runOperationModalForWindow:web.window delegate:nil didRunSelector:NULL contextInfo:NULL];
}

- (void)_webView:(WKWebView *)webView printFrame:(id)frame pdfFirstPageSize:(CGSize)size completionHandler:(void (^)(void))done {
  (void)frame; (void)size;
  [self printWeb:webView];
  done();
}

#pragma mark 下载

- (void)adopt:(WKDownload *)download { download.delegate = self; }

- (void)webView:(WKWebView *)webView navigationAction:(WKNavigationAction *)action didBecomeDownload:(WKDownload *)download {
  (void)action;
  [self adopt:download];
  [self closeIfEmpty:webView];
}

- (void)webView:(WKWebView *)webView navigationResponse:(WKNavigationResponse *)response didBecomeDownload:(WKDownload *)download {
  (void)response;
  [self adopt:download];
  [self closeIfEmpty:webView];
}

/// 右键菜单里的「下载图片」「下载链接的文件」。
- (void)_webView:(WKWebView *)webView contextMenuDidCreateDownload:(WKDownload *)download {
  (void)webView;
  [self adopt:download];
}

- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response suggestedFilename:(NSString *)suggested completionHandler:(void (^)(NSURL *))done {
  (void)response;
  NSURL *folder = [NSFileManager.defaultManager URLsForDirectory:NSDownloadsDirectory inDomains:NSUserDomainMask].firstObject;
  // 后台有的接口把中文名写成 %E4%B8%AD 这样，浏览器会认，这里也要认。
  NSString *name = ([suggested containsString:@"%"] ? suggested.stringByRemovingPercentEncoding : nil) ?: suggested ?: @"";
  NSMutableCharacterSet *bad = [NSMutableCharacterSet characterSetWithRange:NSMakeRange(0, 32)]; // 控制字符。%00 解出来的空字符会把文件名从中间截断
  [bad addCharactersInString:@"/:"];
  name = [[name componentsSeparatedByCharactersInSet:bad] componentsJoinedByString:@"_"];
  if ([name hasPrefix:@"."]) name = [@"_" stringByAppendingString:name]; // 点开头的在访达里看不见
  if (!name.length) name = @"下载";
  NSString *stem = name.stringByDeletingPathExtension, *dot = name.pathExtension.length ? [@"." stringByAppendingString:name.pathExtension] : @"";
  while ([stem lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > 200) stem = [stem substringToIndex:[stem rangeOfComposedCharacterSequenceAtIndex:stem.length - 1].location];
  NSURL *file = [folder URLByAppendingPathComponent:[stem stringByAppendingString:dot]];
  for (int i = 2; [NSFileManager.defaultManager fileExistsAtPath:file.path] || [self.downloads.objectEnumerator.allObjects containsObject:file]; i++) {
    file = [folder URLByAppendingPathComponent:[NSString stringWithFormat:@"%@ %d%@", stem, i, dot]];
  }
  [self.downloads setObject:file forKey:download];
  [self notice:[NSString stringWithFormat:@"正在下载「%@」…", file.lastPathComponent] file:nil from:download];
  done(file);
}

- (void)downloadDidFinish:(WKDownload *)download {
  NSURL *file = [self.downloads objectForKey:download];
  [self.downloads removeObjectForKey:download];
  if (!file) return;
  [self notice:[NSString stringWithFormat:@"已存到「下载」：%@", file.lastPathComponent] file:file from:download];
  // 程序坞里的「下载」跳一下；人不在这个窗口时，图标也跳一下。
  [NSDistributedNotificationCenter.defaultCenter postNotificationName:@"com.apple.DownloadFileFinished" object:file.path];
  [NSApp requestUserAttention:NSInformationalRequest];
}

- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)resume {
  (void)resume;
  [self.downloads removeObjectForKey:download];
  [self notice:[NSString stringWithFormat:@"没有下载成功：%@", error.localizedDescription] file:nil from:download];
}

- (void)notice:(NSString *)text file:(NSURL *)file from:(WKDownload *)download {
  if (!self.noticeCard) {
    self.noticeText = [NSTextField labelWithString:@""];
    self.noticeText.lineBreakMode = NSLineBreakByTruncatingMiddle;
    [self.noticeText setContentCompressionResistancePriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
    [self.noticeText.widthAnchor constraintLessThanOrEqualToConstant:440].active = YES;
    self.noticeButton = OwlButton(@"在访达中显示", self, @selector(revealFile:));
    self.noticeCard = OwlCard(@[ self.noticeText, self.noticeButton ]);
  }
  self.noticeText.stringValue = self.noticeText.toolTip = text;
  self.noticeFile = file;
  self.noticeButton.hidden = !file;
  NSWindow *window = download.webView.window.visible ? download.webView.window : self.window;
  NSView *content = window.contentView;
  if (self.noticeCard.superview != content) {
    [self.noticeCard removeFromSuperview];
    [content addSubview:self.noticeCard];
    [NSLayoutConstraint activateConstraints:@[
      // 放在标题栏下面。底下是输入框，压在上面会挡住发送和模型按钮。
      [self.noticeCard.centerXAnchor constraintEqualToAnchor:content.centerXAnchor], [self.noticeCard.topAnchor constraintEqualToAnchor:content.topAnchor constant:window == self.window ? kBar + 8 : 8],
    ]];
  }
  [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(hideNotice) object:nil];
  if (!self.downloads.count) [self performSelector:@selector(hideNotice) withObject:nil afterDelay:8];
}

- (void)hideNotice { [self.noticeCard removeFromSuperview]; }

- (void)revealFile:(id)sender {
  (void)sender;
  if (self.noticeFile) [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[ self.noticeFile ]];
  [self hideNotice];
}

#pragma mark 查找

/// 网页自己有搜索框的地方（设置、模型）先认 ⌘F；别处轮到这里，在整页文字里找。
- (void)showFind:(id)sender {
  (void)sender;
  WKWebView *web = [self front];
  if (!web) return;
  if (!self.findCard) {
    self.findField = [NSSearchField new];
    self.findField.placeholderString = @"在页面里查找";
    self.findField.sendsWholeSearchString = YES; // 按回车才找，免得边打字边跳
    self.findField.target = self;
    self.findField.action = @selector(findNext:);
    self.findField.delegate = self;
    [self.findField.widthAnchor constraintEqualToConstant:220].active = YES;
    self.findNote = [NSTextField labelWithString:@""];
    self.findNote.textColor = NSColor.secondaryLabelColor;
    self.findCard = OwlCard(@[ self.findField, self.findNote, OwlButton(@"上一个", self, @selector(findPrevious:)),
                               OwlButton(@"下一个", self, @selector(findNext:)), OwlButton(@"完成", self, @selector(hideFind:)) ]);
  }
  NSView *content = web.window.contentView;
  if (self.findCard.superview != content) {
    [self.findCard removeFromSuperview];
    [content addSubview:self.findCard];
    [NSLayoutConstraint activateConstraints:@[
      [self.findCard.trailingAnchor constraintEqualToAnchor:content.trailingAnchor constant:-16],
      [self.findCard.topAnchor constraintEqualToAnchor:content.topAnchor constant:web == self.web ? kBar + 8 : 8],
    ]];
  }
  self.findWeb = web;
  [web.window makeFirstResponder:self.findField];
}

- (void)hideFind:(id)sender {
  (void)sender;
  NSWindow *window = self.findCard.window;
  [self.findCard removeFromSuperview];
  [window makeFirstResponder:self.findWeb];
}

- (void)findNext:(id)sender { (void)sender; [self find:NO]; }
- (void)findPrevious:(id)sender { (void)sender; [self find:YES]; }

- (void)find:(BOOL)backwards {
  NSString *text = self.findField.stringValue;
  self.findNote.stringValue = @"";
  if (!text.length) return;
  WKFindConfiguration *how = [WKFindConfiguration new];
  how.backwards = backwards;
  [self.findWeb findString:text withConfiguration:how completionHandler:^(WKFindResult *result) {
    self.findNote.stringValue = result.matchFound ? @"" : @"没有找到";
  }];
}

- (BOOL)control:(NSControl *)control textView:(NSTextView *)textView doCommandBySelector:(SEL)command {
  (void)control; (void)textView;
  if (command != @selector(cancelOperation:)) return NO;
  [self hideFind:nil];
  return YES;
}

#pragma mark 菜单里的动作

/// 最前面那个窗口里的网页。前面不是网页窗口、或者还在启动画面时是空的。
- (WKWebView *)front {
  NSWindow *key = NSApp.keyWindow.sheetParent ?: NSApp.keyWindow;
  for (OwlFrame *popup in self.popups) if (popup == key) return popup.web;
  return key == self.window && self.loaded ? self.web : nil;
}

- (BOOL)validateMenuItem:(NSMenuItem *)item {
  if (item.action == @selector(command:)) return ![item.representedObject hasPrefix:@"act:"] || [item.representedObject isEqual:@"act:new"] || (self.loaded && self.window.visible);
  if (item.action == @selector(findNext:) || item.action == @selector(findPrevious:)) return self.findField.stringValue.length && self.findWeb.window.visible;
  if (item.action == @selector(browse:)) return YES;
  if (item.action == @selector(reload:)) return [self front] || self.waiting;
  return [self front] != nil;
}

/// 把菜单命令交给网页。窗口没开就先打开，网页准备好之后再送。
- (void)command:(NSMenuItem *)sender {
  self.pending = sender.representedObject;
  if (!self.window.visible || !self.window.keyWindow) [self.host openPage:nil];
  [self flush:0];
}

- (void)flush:(int)tries {
  NSString *name = self.pending;
  if (!name || !self.loaded) return;
  // 首页挂上来之前没有人接命令；停在登录页、引导页时等三秒就算了。
  [self.web callAsyncJavaScript:@"if (!document.querySelector('.home')) return false;"
                                @"window.dispatchEvent(new CustomEvent('owlagent:menu', { detail: name }));"
                                @"return true;"
                      arguments:@{ @"name" : name } inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id done, NSError *error) {
    (void)error;
    if (self.pending != name) return;
    if ([done isEqual:@YES] || tries >= 10) { self.pending = nil; return; }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ if (self.pending == name) [self flush:tries + 1]; });
  }];
}

- (void)browse:(id)sender {
  // 开着哪一页就在浏览器里开哪一页；还没有页面时走老办法，先把后台启动起来。
  if (self.loaded && [self local:self.web.URL]) [NSWorkspace.sharedWorkspace openURL:self.web.URL];
  else [self.host openInBrowser:sender];
}

- (void)print:(id)sender { (void)sender; [self printWeb:[self front]]; }

- (void)reload:(id)sender {
  WKWebView *web = [self front];
  if (!web) [self retry:sender];
  else if (web == self.web) [self again];
  else [web reload];
}

static const CGFloat kZooms[] = { 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3 };

- (CGFloat)savedZoom {
  CGFloat zoom = [NSUserDefaults.standardUserDefaults doubleForKey:@"zoom"];
  return zoom >= 0.5 && zoom <= 3 ? zoom : 1;
}

/// tag：1 放大，-1 缩小，0 回到实际大小。
- (void)zoom:(NSMenuItem *)sender {
  WKWebView *web = [self front];
  CGFloat now = web.pageZoom, next = now;
  int count = sizeof kZooms / sizeof *kZooms;
  if (sender.tag == 0) next = 1;
  if (sender.tag > 0) for (int i = count - 1; i >= 0; i--) if (kZooms[i] > now + 0.01) next = kZooms[i];
  if (sender.tag < 0) for (int i = 0; i < count; i++) if (kZooms[i] < now - 0.01) next = kZooms[i];
  web.pageZoom = next;
  if (web != self.web) return;
  [NSUserDefaults.standardUserDefaults setDouble:next forKey:@"zoom"];
  [self syncPage];
}

#pragma mark 屏幕顶部的菜单

static NSMenuItem *OwlItem(NSMenu *menu, NSString *title, id target, SEL action, NSString *key, NSEventModifierFlags flags) {
  NSMenuItem *item = [menu addItemWithTitle:title action:action keyEquivalent:key];
  item.target = target; // 空的走响应链：输入框、网页谁在前面谁来做
  item.keyEquivalentModifierMask = flags;
  return item;
}

static NSMenu *OwlMenu(NSMenu *bar, NSString *title) {
  NSMenu *menu = [[NSMenu alloc] initWithTitle:title];
  [bar addItemWithTitle:title action:nil keyEquivalent:@""].submenu = menu;
  return menu;
}

- (void)buildMenu {
  NSMenu *bar = [NSMenu new], *menu = OwlMenu(bar, @"OwlAgent");
  id host = self.host;
  menu.autoenablesItems = NO; // 开机自启、可选组件能不能点由主程序定
  OwlItem(menu, @"关于 OwlAgent", NSApp, @selector(orderFrontStandardAboutPanel:), @"", 0);
  [menu addItem:NSMenuItem.separatorItem];
  OwlItem(menu, @"设置…", self, @selector(command:), @",", kCommand).representedObject = @"settings";
  [host addServiceItemsTo:menu];
  [menu addItem:NSMenuItem.separatorItem];
  NSApp.servicesMenu = OwlMenu(menu, @"服务");
  [menu addItem:NSMenuItem.separatorItem];
  OwlItem(menu, @"隐藏 OwlAgent", NSApp, @selector(hide:), @"h", kCommand);
  OwlItem(menu, @"隐藏其他", NSApp, @selector(hideOtherApplications:), @"h", kCommand | kOption);
  OwlItem(menu, @"全部显示", NSApp, @selector(unhideAllApplications:), @"", 0);
  [menu addItem:NSMenuItem.separatorItem];
  OwlItem(menu, @"退出 OwlAgent", NSApp, @selector(terminate:), @"q", kCommand);

  menu = OwlMenu(bar, @"文件");
  OwlItem(menu, @"新建对话", self, @selector(command:), @"n", kCommand).representedObject = @"act:new";
  [menu addItem:NSMenuItem.separatorItem];
  OwlItem(menu, @"关闭窗口", nil, @selector(performClose:), @"w", kCommand);
  OwlItem(menu, @"在浏览器中打开", self, @selector(browse:), @"b", kCommand | kShift);
  [menu addItem:NSMenuItem.separatorItem];
  OwlItem(menu, @"打印…", self, @selector(print:), @"p", kCommand);

  menu = OwlMenu(bar, @"编辑");
  OwlItem(menu, @"撤销", nil, @selector(undo:), @"z", kCommand);
  OwlItem(menu, @"重做", nil, @selector(redo:), @"z", kCommand | kShift);
  [menu addItem:NSMenuItem.separatorItem];
  OwlItem(menu, @"剪切", nil, @selector(cut:), @"x", kCommand);
  OwlItem(menu, @"拷贝", nil, @selector(copy:), @"c", kCommand);
  OwlItem(menu, @"粘贴", nil, @selector(paste:), @"v", kCommand);
  OwlItem(menu, @"粘贴并匹配样式", nil, @selector(pasteAsPlainText:), @"v", kCommand | kShift | kOption);
  OwlItem(menu, @"删除", nil, @selector(delete:), @"", 0);
  OwlItem(menu, @"全选", nil, @selector(selectAll:), @"a", kCommand);
  [menu addItem:NSMenuItem.separatorItem];
  NSMenu *find = OwlMenu(menu, @"查找");
  OwlItem(find, @"查找…", self, @selector(showFind:), @"f", kCommand);
  OwlItem(find, @"查找下一个", self, @selector(findNext:), @"g", kCommand);
  OwlItem(find, @"查找上一个", self, @selector(findPrevious:), @"g", kCommand | kShift);

  menu = OwlMenu(bar, @"显示");
  OwlItem(menu, @"显示或隐藏边栏", self, @selector(command:), @"s", kCommand | kControl).representedObject = @"act:sidebar";
  OwlItem(menu, @"显示或隐藏工作台", self, @selector(command:), @"i", kCommand | kOption).representedObject = @"act:workbench";
  [menu addItem:NSMenuItem.separatorItem];
  OwlItem(menu, @"实际大小", self, @selector(zoom:), @"0", kCommand);
  OwlItem(menu, @"放大", self, @selector(zoom:), @"+", kCommand).tag = 1;
  NSMenuItem *plain = OwlItem(menu, @"放大", self, @selector(zoom:), @"=", kCommand); // 加号和等号同一个键，不按 Shift 也要认
  plain.tag = 1;
  plain.hidden = YES;
  plain.allowsKeyEquivalentWhenHidden = YES;
  OwlItem(menu, @"缩小", self, @selector(zoom:), @"-", kCommand).tag = -1;
  [menu addItem:NSMenuItem.separatorItem];
  OwlItem(menu, @"重新载入", self, @selector(reload:), @"r", kCommand);
  [menu addItem:NSMenuItem.separatorItem];
  OwlItem(menu, @"进入全屏幕", nil, @selector(toggleFullScreen:), @"f", kCommand | kControl);

  menu = OwlMenu(bar, @"窗口");
  OwlItem(menu, @"最小化", nil, @selector(performMiniaturize:), @"m", kCommand);
  OwlItem(menu, @"缩放", nil, @selector(performZoom:), @"", 0);
  [menu addItem:NSMenuItem.separatorItem];
  OwlItem(menu, @"前置全部窗口", NSApp, @selector(arrangeInFront:), @"", 0);
  NSApp.windowsMenu = menu;

  menu = OwlMenu(bar, @"帮助");
  OwlItem(menu, @"OwlAgent 使用说明", host, @selector(openGuide:), @"", 0);
  OwlItem(menu, @"打开日志文件夹", host, @selector(openLogs:), @"", 0);
  NSApp.helpMenu = menu;
  NSApp.mainMenu = bar;
}

@end
