// OwlAgent 自己的窗口：用系统自带的 WebKit 显示本机网页，外加屏幕顶部的菜单。
// 后台服务的启动、停止、状态都归 main.m，这里只管看得见的部分。
#import <Cocoa/Cocoa.h>

/// 窗口自己做不了、要请主程序做的事。
@protocol OwlWindowHost <NSObject>
- (void)startService;                     // 启动后台。结果经 serviceReady / serviceFailed 告诉窗口
- (void)openPage:(id)sender;              // 打开窗口，后台没起来就一起启动
- (void)openInBrowser:(id)sender;         // 用默认浏览器打开，后台没起来就先启动
- (void)openLogs:(id)sender;
- (void)openGuide:(id)sender;
- (void)addServiceItemsTo:(NSMenu *)menu; // 可选组件、开机自动启动
@end

@interface OwlWindow : NSObject
@property(readonly) BOOL visible; // 主窗口开着
@property(readonly) BOOL loaded;  // 网页已经显示出来
@property(readonly) BOOL waiting; // 窗口开着，还在等后台

- (instancetype)initWithHost:(id<OwlWindowHost>)host;
- (void)show;
- (void)closeAll;

- (void)serviceStarting:(NSString *)title;
/// data 是数据目录：里面的守卫档案记着后台的进程号，变了就说明后台重启过，要核对网页是不是还配得上。
- (void)serviceReady:(NSInteger)port data:(NSString *)data;
/// 窗口里正等着就显示原因并返回 YES；没有窗口可显示返回 NO，由主程序决定要不要弹窗。
- (BOOL)serviceFailed:(NSString *)title reason:(NSString *)reason;

/// 手动退出前检查未保存的改动。已载入的网页无响应时，也要先请用户确认。
- (void)unsaved:(void (^)(BOOL unsaved))reply;
@end

/// 读本机后台的一个接口，在主线程回答。读不到时是 nil。
void OwlFetch(NSInteger port, NSString *route, void (^done)(NSDictionary *value));
