// 连接到验收脚本临时开的本机端口，调用窗口里实际使用的 OwlFetch。
#import "../window.h"
#import <WebKit/WebKit.h>
#include <stdio.h>

// 只驱动窗口的状态变化，不打开菜单栏、网页或后台。
@interface OwlWindow (RecoveryTest)
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView;
- (void)revealIfWaitingFor:(NSUInteger)page;
- (void)unsaved:(void (^)(BOOL))reply ifUnavailable:(BOOL)fallback;
- (void)retry:(id)sender;
- (void)reveal;
@end

@interface RecoveryWindow : OwlWindow
@property NSUInteger loads, reloads, messages;
@property BOOL hiddenForTest, failed;
@end

@implementation RecoveryWindow
- (BOOL)visible { return !self.hiddenForTest; }
- (void)load { self.loads++; }
- (void)again { self.reloads++; }
- (void)splash:(NSString *)title detail:(NSString *)detail failed:(BOOL)failed {
  (void)title; (void)detail;
  self.failed = failed;
  self.messages++;
}
@end

static BOOL checkRecovery(void) {
  // 不调用 initWithHost，避免需要真实的图形会话。用非空对象表示窗口已经创建。
  RecoveryWindow *window = [RecoveryWindow new];
  NSMutableArray<NSDate *> *crashes = [NSMutableArray array];
  [window setValue:crashes forKey:@"crashes"];
  [window setValue:[NSObject new] forKey:@"window"];
  NSString *data = NSTemporaryDirectory();
  [window serviceReady:12001 data:data];
  if (window.loads != 1) return NO;
  NSUInteger firstPage = [[window valueForKey:@"pageGeneration"] unsignedIntegerValue];
  [window webViewWebContentProcessDidTerminate:nil];
  [window setValue:@YES forKey:@"loading"];
  [window revealIfWaitingFor:firstPage];
  if (window.loaded) return NO;
  for (int i = 0; i < 2; i++) [window webViewWebContentProcessDidTerminate:nil];
  if (window.reloads != 2 || !window.failed || window.messages != 1) return NO;
  // 菜单、定时检查、在浏览器里打开、旧页面的回调，都不该让原窗口再次载入。
  [window serviceReady:12001 data:data];
  [window serviceReady:12002 data:data];
  [window serviceStarting:@"正在打开"];
  if (window.loads != 1 || !window.failed || window.messages != 1) return NO;
  [window reveal];
  if (window.loaded || [window serviceFailed:@"启动失败" reason:@"模拟失败"]) return NO;
  [window webViewWebContentProcessDidTerminate:nil];
  if (window.messages != 1 || window.reloads != 2) return NO;
  [window retry:nil];
  [window serviceReady:12002 data:data];
  if (crashes.count || window.failed || window.loads != 2) return NO;
  // 过期的记录不占次数。窗口收起时不重载，打开后可以再试。
  for (int i = 0; i < 2; i++) [crashes addObject:[NSDate dateWithTimeIntervalSinceNow:-120]];
  [window webViewWebContentProcessDidTerminate:nil];
  if (window.reloads != 3 || crashes.count != 1) return NO;
  window.hiddenForTest = YES;
  [window webViewWebContentProcessDidTerminate:nil];
  [window serviceReady:12002 data:data];
  if (window.loads != 2) return NO;
  if (window.reloads != 3 || window.failed) return NO;
  window.hiddenForTest = NO;
  [window serviceReady:12002 data:data];
  return window.loads == 3;
}

// 模拟已发给网页但还没有得到答复的查询，不创建 WKWebView 或真实窗口。
@interface TestPage : NSObject
@property(getter=isLoading) BOOL loading;
@property(copy) void (^reply)(id, NSError *);
@end

@implementation TestPage
- (void)evaluateJavaScript:(NSString *)script completionHandler:(void (^)(id, NSError *))reply {
  (void)script;
  self.reply = reply;
}
@end

static BOOL checkExit(void) {
  RecoveryWindow *window = [RecoveryWindow new];
  TestPage *page = [TestPage new];
  [window setValue:page forKey:@"web"];
  // 同一端口的载入还在进行时不重复打开。新服务换了端口，首屏不能继续等旧端口。
  page.loading = YES;
  [window serviceReady:12001 data:NSTemporaryDirectory()];
  [window serviceReady:12002 data:NSTemporaryDirectory()];
  if (window.loads != 1) return NO;
  __block int calls = 0;
  __block BOOL prompt = NO;
  void (^answer)(BOOL) = ^(BOOL value) { calls++; prompt = value; };
  [window unsaved:answer];
  if (calls != 1 || prompt || page.reply) return NO;
  [window setValue:@YES forKey:@"loaded"];
  [window unsaved:answer];
  if (!page.reply) return NO;
  page.reply(@NO, nil);
  if (calls != 2 || prompt) return NO;
  [window unsaved:answer];
  page.reply(@YES, nil);
  if (calls != 3 || !prompt) return NO;
  [window unsaved:answer];
  page.reply(@NO, [NSError errorWithDomain:@"TestPage" code:1 userInfo:nil]);
  if (calls != 4 || !prompt) return NO;
  [window unsaved:answer];
  page.reply(NSNull.null, nil);
  if (calls != 5 || !prompt) return NO;
  [window unsaved:answer ifUnavailable:NO];
  page.reply(nil, nil);
  if (calls != 6 || prompt) return NO;
  [window unsaved:answer];
  NSDate *end = [NSDate dateWithTimeIntervalSinceNow:8];
  while (calls == 6 && end.timeIntervalSinceNow > 0) {
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
  }
  if (calls != 7 || !prompt) return NO;
  page.reply(@NO, nil); // 迟到的答复不能再决定一次退出
  return calls == 7 && prompt;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc == 2 && [[NSString stringWithUTF8String:argv[1]] isEqual:@"--check-exit"]) {
      if (!checkExit()) { fputs("FAIL exit confirmation\n", stderr); return 3; }
      puts("PASS exit confirmation");
      return 0;
    }
    if (argc == 2 && [[NSString stringWithUTF8String:argv[1]] isEqual:@"--check-recovery"]) {
      if (!checkRecovery()) { fputs("FAIL window recovery\n", stderr); return 3; }
      puts("PASS window recovery");
      return 0;
    }
    if (argc != 3) return 2;
    NSInteger port = [NSString stringWithUTF8String:argv[1]].integerValue;
    NSString *route = [NSString stringWithUTF8String:argv[2]];
    __block BOOL finished = NO, accepted = NO, correctQueue = NO;
    OwlFetch(port, route, ^(NSDictionary *info) {
      correctQueue = NSThread.isMainThread;
      accepted = info != nil;
      finished = YES;
    });
    NSDate *end = [NSDate dateWithTimeIntervalSinceNow:10];
    while (!finished && end.timeIntervalSinceNow > 0) {
      [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
    }
    if (!finished || !correctQueue) return 1;
    puts(accepted ? "ACCEPT" : "REJECT");
    return 0;
  }
}
