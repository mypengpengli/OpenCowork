
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>

static void (*sendEventToHost)(int);
static NSStatusItem *statusItem;
static NSPanel *banner;
@interface OCMenu : NSObject
@end
@implementation OCMenu
- (void)choose:(id)sender {
    if ([sender tag]==4) {
        AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{(__bridge NSString *)kAXTrustedCheckOptionPrompt:@YES});
        return;
    }
    if ([sender tag]<2) [NSApp activateIgnoringOtherApps:YES];
    [banner orderOut:nil];
    sendEventToHost((int)[sender tag]);
}
@end
static OCMenu *handler;
static NSMenu *commands(void) {
    NSMenu *menu=[NSMenu new];
    NSArray *titles=@[@"OpenCowork",@"自主助手",@"暂停观察与执行",@"退出 OpenCowork",@"请求辅助功能权限"];
    for (NSNumber *n in @[@0,@1,@2,@4,@3]){
        NSMenuItem *item=[menu addItemWithTitle:titles[n.integerValue] action:@selector(choose:) keyEquivalent:n.intValue==3?@"q":@""];
        item.target=handler;
        item.tag=n.integerValue;
    }
    return menu;
}
void oc_install(void (*callback)(int)) {
    sendEventToHost=callback;
    handler=[OCMenu new];
    statusItem=[NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    statusItem.button.title=@"OC";
    statusItem.button.toolTip=@"OpenCowork";
    statusItem.menu=commands();
    NSMenu *main=[NSMenu new];
    [main addItemWithTitle:@"OpenCowork" action:nil keyEquivalent:@""].submenu=commands();
    NSMenu *edit=[[NSMenu alloc] initWithTitle:@"编辑"];
    [edit addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
    [edit addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [edit addItemWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"];
    [edit addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [edit addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    [main addItemWithTitle:@"编辑" action:nil keyEquivalent:@""].submenu=edit;
    NSApp.mainMenu=main;
}
void oc_notify(const char *title,const char *text) {
    if (!CGPreflightScreenCaptureAccess()) return;
    NSDictionary *session=CFBridgingRelease(CGSessionCopyCurrentDictionary());
    if (![session[(__bridge NSString *)kCGSessionOnConsoleKey] boolValue] || [session[@"CGSSessionScreenIsLocked"] boolValue]) return;
    [banner orderOut:nil];
    NSRect frame=NSScreen.mainScreen.visibleFrame;
    NSRect rect=NSMakeRect(NSMaxX(frame)-378,NSMinY(frame)+18,360,98);
    banner=[[NSPanel alloc] initWithContentRect:rect styleMask:NSWindowStyleMaskBorderless|NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
    banner.level=NSFloatingWindowLevel;
    banner.hasShadow=YES;
    NSButton *button=[NSButton buttonWithTitle:[NSString stringWithFormat:@"%s\n%s",title,text] target:handler action:@selector(choose:)];
    button.tag=1;
    button.bordered=NO;
    button.frame=banner.contentView.bounds;
    [(NSCell *)button.cell setWraps:YES];
    [banner.contentView addSubview:button];
    [banner orderFrontRegardless];
    NSPanel *current=banner;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,7*NSEC_PER_SEC),dispatch_get_main_queue(),^{[current orderOut:nil];});
}
