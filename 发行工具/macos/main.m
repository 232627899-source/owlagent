// OwlAgent 的 Mac 程序。窗口、网页和屏幕顶部的菜单在 window.m，这里管菜单栏图标和后台服务：
// 把菜单点击转成随包启动器的命令，把启动器说的状态显示出来、告诉窗口。
// 启动、停止、看护和开机自启的逻辑都在 app/scripts/posix-launcher.mjs，这里不另写一套。
// 随包程序放在 Contents/Resources，数据在用户主目录的 .owlagent，绝不往应用程序包里写东西。
#import "window.h"
#import <sys/sysctl.h>

/// 一次启动器命令的结果。output 是标准输出，message 是给人看的出错原因。
@interface OwlResult : NSObject
@property int code;
@property(copy) NSString *output;
@property(copy) NSString *message;
@end
@implementation OwlResult
@end

@interface OwlApp : NSObject <NSApplicationDelegate, NSMenuDelegate, OwlWindowHost>
@property(strong) OwlWindow *window;
@property(strong) NSStatusItem *item;
@property(strong) NSMenuItem *stateItem;
@property(strong) NSMenuItem *openItem;
@property(strong) NSMenuItem *browserItem;
@property(strong) NSMenuItem *restartItem;
@property(strong) NSMutableArray<NSMenuItem *> *autostartItems; // 菜单栏图标里一个，屏幕顶部菜单里一个
@property(strong) NSMutableArray<NSMenuItem *> *componentItems;
@property(strong) NSMenuItem *versionItem;
@property(copy) NSDictionary *info;         // 启动时的 Info.plist，用来看应用后来有没有被换成新版
@property(strong) dispatch_queue_t queue;   // 命令一个一个来，不会同时启动又停止
@property(strong) dispatch_queue_t installQueue; // 装组件单独排队：下载要很久，不能挡住打开和退出
@property(strong) NSTask *installTask;      // 正在跑的安装程序，退出时要先结束它
@property(copy) NSString *installing;       // 正在安装的组件名，没有在装就是 nil
@property(copy) NSString *logs;
@property NSInteger port;                   // 后台的端口，问到状态之前是 0
@property BOOL background;
@property BOOL outdated;                    // 程序已经换成新版，在跑的还是旧的
@property BOOL busy;
@property BOOL quitting;
@property BOOL usable;                      // 位置和芯片都没问题，才去碰后台服务
@end

@implementation OwlApp

- (NSString *)resource:(NSString *)rel {
  return [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:rel];
}

#pragma mark 调用随包启动器

- (OwlResult *)launcher:(NSArray<NSString *> *)arguments {
  return [self launcher:arguments started:nil];
}

/// started 在程序起来之后、等它结束之前调一次，把它交给需要中途结束它的一方。
- (OwlResult *)launcher:(NSArray<NSString *> *)arguments started:(void (^)(NSTask *))started {
  OwlResult *result = [OwlResult new];
  result.code = -1;
  result.output = @"";
  NSTask *task = [NSTask new];
  task.executableURL = [NSURL fileURLWithPath:[self resource:@"runtime/node/bin/node"]];
  task.arguments = [@[ [self resource:@"app/scripts/posix-launcher.mjs"] ] arrayByAddingObjectsFromArray:arguments];
  task.currentDirectoryURL = [NSURL fileURLWithPath:NSHomeDirectory()];
  NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
  env[@"OWLAGENT_LAUNCHER"] = @"app";
  if (!env[@"LANG"]) env[@"LANG"] = @"zh_CN.UTF-8";
  task.environment = env;
  // 输出落到临时文件而不是管道：启动器会留下后台进程，管道被它们占着就等不到结尾。
  NSString *base = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
  NSString *outPath = [base stringByAppendingString:@".out"], *errPath = [base stringByAppendingString:@".err"];
  NSDictionary *mode = @{NSFilePosixPermissions : @0600};
  [NSFileManager.defaultManager createFileAtPath:outPath contents:nil attributes:mode];
  [NSFileManager.defaultManager createFileAtPath:errPath contents:nil attributes:mode];
  NSFileHandle *out = [NSFileHandle fileHandleForWritingAtPath:outPath], *err = [NSFileHandle fileHandleForWritingAtPath:errPath];
  task.standardInput = NSFileHandle.fileHandleWithNullDevice;
  task.standardOutput = out ?: NSFileHandle.fileHandleWithNullDevice;
  task.standardError = err ?: NSFileHandle.fileHandleWithNullDevice;
  NSError *error = nil;
  if ([task launchAndReturnError:&error]) {
    if (started) started(task);
    [task waitUntilExit];
    result.code = task.terminationReason == NSTaskTerminationReasonExit ? task.terminationStatus : -1;
  } else {
    result.message = [NSString stringWithFormat:@"随包的运行程序没能打开：%@", error.localizedDescription];
  }
  [out closeFile];
  [err closeFile];
  result.output = [NSString stringWithContentsOfFile:outPath encoding:NSUTF8StringEncoding error:nil] ?: @"";
  NSString *errors = [NSString stringWithContentsOfFile:errPath encoding:NSUTF8StringEncoding error:nil] ?: @"";
  [NSFileManager.defaultManager removeItemAtPath:outPath error:nil];
  [NSFileManager.defaultManager removeItemAtPath:errPath error:nil];
  if (result.code == 3) result.message = @"程序文件不完整。请重新下载安装包，把新的 OwlAgent 拖进「应用程序」文件夹替换。你的数据不受影响。";
  if (result.code != 0 && !result.message) {
    NSString *text = [errors stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (!text.length) text = [result.output stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (text.length > 600) text = [text substringFromIndex:text.length - 600];
    result.message = text.length ? text : [NSString stringWithFormat:@"启动器没有说明原因（退出码 %d）。", result.code];
  }
  return result;
}

- (NSDictionary *)json:(NSString *)text {
  // 只认最后一行：前面可能有给人看的提示。
  NSString *line = [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  id value = [NSJSONSerialization JSONObjectWithData:[line dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
  if (!value) {
    line = [line componentsSeparatedByString:@"\n"].lastObject ?: @"";
    value = [NSJSONSerialization JSONObjectWithData:[line dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
  }
  return [value isKindOfClass:NSDictionary.class] ? value : nil;
}

#pragma mark 状态

/// 读一次状态并刷新菜单。只在后台队列里调用。返回启动器报的状态名。
- (NSString *)refresh {
  NSDictionary *status = [self json:[self launcher:@[ @"status", @"--json" ]].output];
  NSDictionary *autostart = [self json:[self launcher:@[ @"autostart", @"status", @"--json" ]].output];
  NSString *state = [status[@"state"] isKindOfClass:NSString.class] ? status[@"state"] : @"";
  NSString *logs = [status[@"logs"] isKindOfClass:NSString.class] ? status[@"logs"] : nil;
  NSString *data = [status[@"data"] isKindOfClass:NSString.class] ? status[@"data"] : nil;
  NSInteger port = [status[@"port"] isKindOfClass:NSNumber.class] ? [status[@"port"] integerValue] : 0;
  NSNumber *enabled = [autostart[@"enabled"] isKindOfClass:NSNumber.class] ? autostart[@"enabled"] : nil;
  // 从磁盘现读，NSBundle 一直记着启动时的内容。应用正在被替换时读不到，那就先不改。
  NSURL *plist = [NSURL fileURLWithPath:[NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"Contents/Info.plist"]];
  NSString *build = [NSDictionary dictionaryWithContentsOfURL:plist error:nil][@"CFBundleVersion"];
  dispatch_async(dispatch_get_main_queue(), ^{
    if (logs) self.logs = logs;
    for (NSMenuItem *entry in self.autostartItems) {
      entry.enabled = enabled != nil;
      entry.state = enabled.boolValue ? NSControlStateValueOn : NSControlStateValueOff;
    }
    // 换了新版只提示，不自己重开：没有公证的新版第一次打开会被系统拦下，这边先退出的话图标就没了，用户也不知道为什么。
    if (build) self.versionItem.title = [NSString stringWithFormat:[build isEqual:self.info[@"CFBundleVersion"]] ? @"版本 %@" : @"窗口和图标还是 %@ 版，退出再打开就会更新", self.info[@"CFBundleShortVersionString"]];
    BOOL hot = [state isEqualToString:@"HOT"];
    self.outdated = hot && [status[@"outdated"] isEqual:@YES];
    if (self.busy) return;
    if (self.outdated) self.stateItem.title = [NSString stringWithFormat:@"新版已装好，%@", status[@"outdatedHint"] ?: @"重新启动后生效"];
    else if (hot) self.stateItem.title = port ? [NSString stringWithFormat:@"正在运行，端口 %ld", (long)port] : @"正在运行";
    else if ([state isEqualToString:@"STARTING"]) self.stateItem.title = @"正在启动…";
    else if ([state isEqualToString:@"COLD"]) self.stateItem.title = @"没有在运行";
    else self.stateItem.title = @"读不到状态";
    self.item.button.appearsDisabled = !hot;
    if (!hot || !port) return;
    self.port = port;
    [self.window serviceReady:port data:data];
  });
  return state;
}

- (void)setBusy:(BOOL)busy title:(NSString *)title {
  self.busy = busy;
  if (title) self.stateItem.title = title;
  self.browserItem.enabled = self.restartItem.enabled = !busy;
  self.openItem.enabled = !self.quitting; // 正在启动时也能点：先把窗口打开，里面写着正在启动
  if (busy) self.item.button.appearsDisabled = YES;
}

/// 跑一条命令，跑完刷新状态。启动后最多跟一分钟，等它从「正在启动」变成「正在运行」。
- (void)perform:(NSArray<NSString *> *)command title:(NSString *)title failure:(NSString *)failure quiet:(BOOL)quiet {
  if (self.busy || self.quitting) return;
  [self setBusy:YES title:title];
  [self.window serviceStarting:title];
  dispatch_async(self.queue, ^{
    OwlResult *result = [self launcher:command];
    dispatch_sync(dispatch_get_main_queue(), ^{ [self setBusy:NO title:nil]; });
    NSString *state = [self refresh];
    for (int i = 0; i < 30 && result.code == 0 && [state isEqualToString:@"STARTING"] && !self.quitting; i++) {
      [NSThread sleepForTimeInterval:2];
      state = [self refresh];
    }
    dispatch_async(dispatch_get_main_queue(), ^{
      if (self.quitting) return;
      if (result.code == 0) {
        if (!self.window.waiting || [state isEqualToString:@"HOT"]) return;
        // 开机自启尊重上次的「停止」，不会拉起后台；这时用户自己打开了窗口，就该启动。
        if ([command containsObject:@"--auto"]) [self startService];
        else [self.window serviceFailed:failure reason:@"后台已经收到启动命令，但还没有就绪。请稍等再点「重试」，或者看看日志里写了什么。"];
        return;
      }
      self.stateItem.title = failure;
      // 窗口开着就写在窗口里。开机自启时不弹窗打断人，菜单第一行会写着没启动成。
      if (![self.window serviceFailed:failure reason:result.message] && !quiet) [self alert:failure text:result.message logs:YES];
    });
  });
}

/// 弹窗之前把程序带到最前面。关掉最后一个窗口时程序隐藏了自己（见 window.m），不先恢复，弹窗会一起藏着，看起来像卡死。
- (void)comeForward {
  if (NSApp.hidden) [NSApp unhideWithoutActivation];
  [NSApp activate];
}

- (void)alert:(NSString *)title text:(NSString *)text logs:(BOOL)logs {
  [self comeForward];
  NSAlert *alert = [NSAlert new];
  alert.messageText = title;
  alert.informativeText = text ?: @"";
  [alert addButtonWithTitle:@"好"];
  if (logs) [alert addButtonWithTitle:@"打开日志文件夹"];
  if ([alert runModal] == NSAlertSecondButtonReturn) [self openLogs:nil];
}

#pragma mark 菜单

/// start 对已经在运行的服务什么都不做，不会重复启动；程序已经换成新版、又没有任务在做时，会先重启到新版。
- (void)startService {
  [self perform:@[ @"start", @"--no-open" ] title:@"正在启动…" failure:@"OwlAgent 没能启动" quiet:NO];
}

/// 打开窗口。窗口本来就开着、网页也在，先把它带到最前面，再看后台：停了就启动，换了新版就重启，都没有就什么也不动。
/// 后台停掉时网页会请用户「重新打开 OwlAgent」，走的就是这里。
- (void)openPage:(id)sender {
  (void)sender;
  if (!self.usable || self.quitting) return;
  BOOL ready = self.window.visible && self.window.loaded;
  [self.window show];
  if (!ready) { [self startService]; return; }
  if (self.busy) return;
  dispatch_async(self.queue, ^{
    NSString *state = [self refresh];
    dispatch_async(dispatch_get_main_queue(), ^{ if (self.outdated || ![state isEqualToString:@"HOT"]) [self startService]; });
  });
}

/// 不带 --no-open，由启动器用默认浏览器打开。
- (void)openInBrowser:(id)sender {
  (void)sender;
  [self perform:@[ @"start" ] title:@"正在打开…" failure:@"OwlAgent 没能启动" quiet:NO];
}

- (void)restart:(id)sender {
  (void)sender;
  [self perform:@[ @"restart", @"--no-open" ] title:@"正在重新启动…" failure:@"OwlAgent 没能重新启动" quiet:NO];
}

- (void)toggleAutostart:(NSMenuItem *)sender {
  BOOL on = sender.state != NSControlStateValueOn;
  dispatch_async(self.queue, ^{
    OwlResult *result = [self launcher:@[ @"autostart", on ? @"on" : @"off" ]];
    [self refresh];
    if (result.code == 0) return;
    dispatch_async(dispatch_get_main_queue(), ^{
      [self alert:on ? @"没能打开开机自动启动" : @"没能关闭开机自动启动" text:result.message logs:NO];
    });
  });
}

/// 可选组件：打开子菜单时现问安装器有哪些、装没装。清单和下载都归它管，这里只显示。
- (void)loadComponentsInto:(NSMenu *)menu {
  dispatch_async(self.queue, ^{
    OwlResult *result = [self launcher:@[ @"components", @"--json" ]];
    NSArray *modules = [self json:result.output][@"modules"];
    dispatch_async(dispatch_get_main_queue(), ^{
      if (![modules isKindOfClass:NSArray.class]) return;
      [menu removeAllItems];
      for (NSDictionary *module in modules) {
        if (![module isKindOfClass:NSDictionary.class] || ![module[@"supported"] boolValue]) continue;
        NSString *state = [module[@"state"] isKindOfClass:NSString.class] ? module[@"state"] : @"";
        BOOL installed = [@[ @"installed", @"manual" ] containsObject:state]; // manual＝用户自己放进去的，同样能用
        NSString *verb = [state isEqual:@"outdated"] ? @"更新" : [state isEqual:@"broken"] ? @"修复" : @"安装";
        NSString *size = [NSByteCountFormatter stringFromByteCount:[module[@"downloadBytes"] longLongValue] countStyle:NSByteCountFormatterCountStyleFile];
        NSString *title = installed ? [NSString stringWithFormat:@"%@（已安装）", module[@"name"]] : [NSString stringWithFormat:@"%@%@（下载 %@）", verb, module[@"name"], size];
        NSMenuItem *entry = [self add:title action:@selector(installComponent:) key:@"" to:menu];
        entry.representedObject = module;
        entry.enabled = !installed && !self.installing;
        entry.state = installed ? NSControlStateValueOn : NSControlStateValueOff;
      }
    });
  });
}

- (void)installComponent:(NSMenuItem *)sender {
  if (self.installing || self.quitting) return;
  NSDictionary *module = sender.representedObject;
  NSString *name = module[@"name"];
  [self comeForward];
  NSAlert *ask = [NSAlert new];
  ask.messageText = [NSString stringWithFormat:@"安装%@？", name];
  ask.informativeText = [NSString stringWithFormat:@"会从官方地址下载并核对文件，可能需要几分钟。装好后不用重启。\n\n许可：%@", module[@"license"] ?: @"见组件自带的说明"];
  [ask addButtonWithTitle:@"安装"];
  [ask addButtonWithTitle:@"取消"];
  if ([ask runModal] != NSAlertFirstButtonReturn) return;
  self.installing = name;
  [self componentTitle:[NSString stringWithFormat:@"正在安装%@…", name] enabled:NO];
  dispatch_async(self.installQueue, ^{
    OwlResult *result = [self launcher:@[ @"components", module[@"id"], @"--yes" ] started:^(NSTask *task) {
      dispatch_sync(dispatch_get_main_queue(), ^{
        self.installTask = task;
        if (self.quitting) [task terminate]; // 刚起来用户就点了退出
      });
    }];
    dispatch_async(dispatch_get_main_queue(), ^{
      self.installTask = nil;
      self.installing = nil;
      [self componentTitle:@"可选组件" enabled:YES];
      if (result.code == 0 || self.quitting) return;
      [self alert:[NSString stringWithFormat:@"%@没有装上", name] text:result.message logs:YES];
    });
  });
}

- (void)componentTitle:(NSString *)title enabled:(BOOL)enabled {
  for (NSMenuItem *entry in self.componentItems) {
    entry.title = title;
    entry.enabled = enabled;
  }
}

- (void)openGuide:(id)sender {
  (void)sender;
  [NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:[self resource:@"使用说明.txt"]]];
}

- (void)openLogs:(id)sender {
  (void)sender;
  NSString *dir = self.logs ?: [NSHomeDirectory() stringByAppendingPathComponent:@".owlagent/app/logs"];
  BOOL isDir = NO;
  if ([NSFileManager.defaultManager fileExistsAtPath:dir isDirectory:&isDir] && isDir) {
    [NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:dir isDirectory:YES]];
  } else {
    [self alert:@"还没有日志" text:@"OwlAgent 启动过一次之后才会有日志。" logs:NO];
  }
}

- (void)menuWillOpen:(NSMenu *)menu {
  if (!self.usable || self.busy) return;
  for (NSMenuItem *entry in self.componentItems) if (entry.submenu == menu) { [self loadComponentsInto:menu]; return; }
  dispatch_async(self.queue, ^{ [self refresh]; });
}

- (NSMenuItem *)add:(NSString *)title action:(SEL)action key:(NSString *)key to:(NSMenu *)menu {
  NSMenuItem *entry = [[NSMenuItem alloc] initWithTitle:title action:action keyEquivalent:key];
  entry.target = action == @selector(terminate:) ? NSApp : self;
  [menu addItem:entry];
  return entry;
}

/// 菜单栏图标和屏幕顶部的菜单里都有这两项。
- (void)addServiceItemsTo:(NSMenu *)menu {
  menu.delegate = self; // 打开菜单时问一次最新状态
  NSMenu *components = [NSMenu new];
  components.delegate = self;
  components.autoenablesItems = NO;
  [self add:@"正在读取…" action:nil key:@"" to:components].enabled = NO;
  NSMenuItem *component = [self add:@"可选组件" action:nil key:@"" to:menu];
  component.submenu = components;
  [self.componentItems addObject:component];
  NSMenuItem *autostart = [self add:@"开机自动启动" action:@selector(toggleAutostart:) key:@"" to:menu];
  autostart.enabled = NO; // 读到当前是开是关之后才能点
  [self.autostartItems addObject:autostart];
}

- (void)buildMenu {
  self.item = [NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
  self.item.button.image = [self owlImage];
  self.item.button.toolTip = @"OwlAgent";
  self.item.button.appearsDisabled = YES;
  NSMenu *menu = [NSMenu new];
  menu.autoenablesItems = NO;
  self.stateItem = [self add:@"正在启动…" action:nil key:@"" to:menu];
  self.stateItem.enabled = NO;
  [menu addItem:NSMenuItem.separatorItem];
  self.openItem = [self add:@"打开 OwlAgent" action:@selector(openPage:) key:@"o" to:menu];
  self.browserItem = [self add:@"在浏览器中打开" action:@selector(openInBrowser:) key:@"b" to:menu];
  self.restartItem = [self add:@"重新启动" action:@selector(restart:) key:@"r" to:menu];
  [self addServiceItemsTo:menu];
  [self add:@"打开日志文件夹" action:@selector(openLogs:) key:@"l" to:menu];
  [menu addItem:NSMenuItem.separatorItem];
  self.versionItem = [self add:[NSString stringWithFormat:@"版本 %@", self.info[@"CFBundleShortVersionString"]] action:nil key:@"" to:menu];
  self.versionItem.enabled = NO;
  NSMenuItem *quit = [self add:@"退出" action:@selector(terminate:) key:@"q" to:menu];
  quit.toolTip = @"停止后台服务并退出，正在进行的对话会先保存";
  self.item.menu = menu;
}

/// 菜单栏图标：猫头鹰头像的单色剪影，跟着浅色、深色菜单栏自动变色。
- (NSImage *)owlImage {
  NSImage *image = [NSImage imageWithSize:NSMakeSize(18, 18) flipped:NO drawingHandler:^BOOL(NSRect rect) {
    (void)rect;
    NSBezierPath *owl = [NSBezierPath bezierPath];
    owl.windingRule = NSWindingRuleEvenOdd;
    [owl moveToPoint:NSMakePoint(2.6, 16.2)];
    [owl curveToPoint:NSMakePoint(15.4, 16.2) controlPoint1:NSMakePoint(5.4, 13.9) controlPoint2:NSMakePoint(12.6, 13.9)];
    [owl curveToPoint:NSMakePoint(9, 1.8) controlPoint1:NSMakePoint(18.6, 9) controlPoint2:NSMakePoint(16.4, 1.8)];
    [owl curveToPoint:NSMakePoint(2.6, 16.2) controlPoint1:NSMakePoint(1.6, 1.8) controlPoint2:NSMakePoint(-0.6, 9)];
    [owl closePath];
    for (int side = -1; side <= 1; side += 2) {
      CGFloat x = 9 + side * 3.3;
      [owl appendBezierPathWithOvalInRect:NSMakeRect(x - 2.7, 6.4, 5.4, 5.4)];
      [owl appendBezierPathWithOvalInRect:NSMakeRect(x - 1.3, 7.8, 2.6, 2.6)];
    }
    [owl moveToPoint:NSMakePoint(8, 5.9)];
    [owl lineToPoint:NSMakePoint(10, 5.9)];
    [owl lineToPoint:NSMakePoint(9, 3.8)];
    [owl closePath];
    [NSColor.blackColor setFill];
    [owl fill];
    return YES;
  }];
  image.template = YES;
  image.accessibilityDescription = @"OwlAgent";
  return image;
}

#pragma mark 启动和退出

/// 位置不对或芯片不对时说清楚怎么办，不带着问题往下跑。返回 nil 表示没问题。
- (NSString *)installProblem {
  NSString *path = NSBundle.mainBundle.bundlePath;
  if ([path containsString:@"/AppTranslocation/"] || [path hasPrefix:@"/Volumes/"]) {
    return @"请先把 OwlAgent 拖进「应用程序」文件夹，再从那里打开。\n\n直接在安装窗口或下载文件夹里打开时，系统会把它放到一个临时的只读位置，开机自动启动等功能会失效。";
  }
  NSData *data = [NSData dataWithContentsOfFile:[self resource:@"owlagent-version.json"]];
  NSDictionary *info = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
  int arm = 0;
  size_t size = sizeof arm;
  BOOL appleSilicon = sysctlbyname("hw.optional.arm64", &arm, &size, NULL, 0) == 0 && arm;
  if ([info[@"arch"] isEqual:@"arm64"] && !appleSilicon) {
    return @"这个安装包是给 Apple 芯片的 Mac 用的，你的 Mac 是 Intel 芯片。\n\n请下载文件名带 x64 的安装包。";
  }
  if ([info[@"arch"] isEqual:@"x64"] && appleSilicon && [self launcher:@[ @"--help" ]].code == -1) {
    return @"这个安装包是给 Intel 芯片的 Mac 用的，你的 Mac 是 Apple 芯片。\n\n请下载文件名带 arm64 的安装包，速度也更快。";
  }
  return nil;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
  self.info = NSBundle.mainBundle.infoDictionary;
  self.background = [NSProcessInfo.processInfo.arguments containsObject:@"--background"];
  self.queue = dispatch_queue_create("com.owlagent.launcher", DISPATCH_QUEUE_SERIAL);
  self.installQueue = dispatch_queue_create("com.owlagent.components", DISPATCH_QUEUE_SERIAL);
  NSString *problem = [self installProblem];
  if (problem) {
    [self alert:@"OwlAgent 还不能在这里运行" text:problem logs:NO];
    [NSApp terminate:nil];
    return;
  }
  self.usable = YES;
  self.autostartItems = [NSMutableArray new];
  self.componentItems = [NSMutableArray new];
  [self buildMenu];
  self.window = [[OwlWindow alloc] initWithHost:self];
  // 登录时自动启动的不弹窗口，还带 --auto：上次是手动停止的就保持停止。
  if (self.background) [self perform:@[ @"start", @"--no-open", @"--auto" ] title:@"正在启动…" failure:@"OwlAgent 没能启动" quiet:YES];
  else [self openPage:nil];
  // 每 5 分钟看一眼后台还在不在，万一整套都没了就拉回来（与 Windows 的计划任务同样的间隔）。点过停止的不会被拉起。
  [NSTimer scheduledTimerWithTimeInterval:300 target:self selector:@selector(checkService:) userInfo:nil repeats:YES];
}

- (void)checkService:(NSTimer *)timer {
  (void)timer;
  if (self.busy || self.quitting) return;
  dispatch_async(self.queue, ^{
    if (self.quitting) return;
    [self launcher:@[ @"start", @"--no-open", @"--auto" ]];
    [self refresh];
  });
}

/// 点程序坞图标，或者已经在运行时再次双击程序：打开窗口。
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)visible {
  (void)sender; (void)visible;
  [self openPage:nil];
  return NO;
}

- (BOOL)applicationSupportsSecureRestorableState:(NSApplication *)app { (void)app; return YES; }

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
  (void)sender;
  if (!self.usable) return NSTerminateNow;
  // 注销、关机时系统会通知每个程序收尾，这里不拦着，后台服务自己会保存。
  NSAppleEventDescriptor *event = NSAppleEventManager.sharedAppleEventManager.currentAppleEvent;
  if ([event attributeDescriptorForKeyword:kAEQuitReason]) return NSTerminateNow;
  if (self.quitting) return NSTerminateLater;
  self.quitting = YES;
  dispatch_async(dispatch_get_main_queue(), ^{
    [self.window unsaved:^(BOOL unsaved) {
      void (^go)(NSDictionary *) = ^(NSDictionary *health) {
        BOOL working = [health[@"busy"] integerValue] > 0 || [health[@"background"] integerValue] > 0;
        if ((!unsaved && !working) || [self confirmQuit:working unsaved:unsaved]) { [self stopAndQuit]; return; }
        self.quitting = NO;
        [NSApp replyToApplicationShouldTerminate:NO];
        if (self.window.waiting && !self.busy) [self startService]; // 刚才在问的时候，启动的结果没有告诉窗口
      };
      if (self.port) OwlFetch(self.port, @"/api/health", go);
      else go(nil);
    }];
  });
  return NSTerminateLater;
}

/// 还有任务在做、或者有没保存的改动时先问一句。返回 YES 是照样退出。
- (BOOL)confirmQuit:(BOOL)working unsaved:(BOOL)unsaved {
  NSMutableArray *why = [NSMutableArray new];
  if (working) [why addObject:@"现在退出，正在写的回复会等它写完再停，最多等 10 分钟；知识库整理、视频导出这类后台任务会中断。"];
  if (unsaved) [why addObject:@"页面可能还有没保存的改动。请先确认已经保存，退出后无法恢复这些改动。"];
  BOOL open = self.window.visible;
  [self comeForward];
  NSAlert *alert = [NSAlert new];
  alert.messageText = working ? @"还有任务在做" : @"退出前请确认已保存";
  alert.informativeText = [why componentsJoinedByString:@"\n\n"];
  [alert addButtonWithTitle:!open ? @"先不退出" : working ? @"只关窗口，让它做完" : @"取消"];
  [alert addButtonWithTitle:@"退出"].hasDestructiveAction = YES;
  if (open && working) [alert addButtonWithTitle:@"取消"].keyEquivalent = @"\033";
  NSModalResponse choice = [alert runModal];
  if (choice == NSAlertFirstButtonReturn && open && working) [self.window closeAll];
  return choice == NSAlertSecondButtonReturn;
}

- (void)stopAndQuit {
  [self.window closeAll];
  // 正在装组件就先结束它，不用等下载完。下过的部分留着，下次安装会接着来。
  BOOL installing = self.installing != nil;
  [self setBusy:YES title:installing ? @"正在取消安装…" : @"正在停止…"];
  [self.installTask terminate];
  dispatch_async(self.queue, ^{
    if (installing) {
      dispatch_sync(self.installQueue, ^{}); // 等安装程序真的退出
      dispatch_sync(dispatch_get_main_queue(), ^{ self.stateItem.title = @"正在停止…"; });
    }
    OwlResult *result = [self launcher:@[ @"stop" ]];
    dispatch_async(dispatch_get_main_queue(), ^{
      if (result.code == 0) { [NSApp replyToApplicationShouldTerminate:YES]; return; }
      [self comeForward];
      NSAlert *alert = [NSAlert new];
      alert.messageText = @"后台服务没有停下来";
      alert.informativeText = result.message ?: @"";
      [alert addButtonWithTitle:@"先不退出"];
      [alert addButtonWithTitle:@"只退出图标，服务继续运行"];
      BOOL leave = [alert runModal] == NSAlertSecondButtonReturn;
      self.quitting = NO;
      [self setBusy:NO title:nil];
      [NSApp replyToApplicationShouldTerminate:leave];
      if (!leave) dispatch_async(self.queue, ^{ [self refresh]; });
    });
  });
}

@end

int main(void) {
  @autoreleasepool {
    NSApplication *app = NSApplication.sharedApplication;
    OwlApp *delegate = [OwlApp new];
    app.delegate = delegate;
    app.activationPolicy = NSApplicationActivationPolicyAccessory;
    [app run];
  }
  return 0;
}
