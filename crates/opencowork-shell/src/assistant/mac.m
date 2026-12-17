
#import <AppKit/AppKit.h>
#import <Vision/Vision.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <QuartzCore/QuartzCore.h>

static NSDictionary *failure(NSString *message) { return @{@"error":message}; }

static uint32_t inputStamp(void) {
    uint32_t total = 0;
    CGEventType types[] = {kCGEventKeyDown,kCGEventLeftMouseDown,kCGEventRightMouseDown,
        kCGEventOtherMouseDown,kCGEventScrollWheel,kCGEventMouseMoved,kCGEventLeftMouseDragged};
    for (unsigned i=0;i<sizeof(types)/sizeof(*types);i++)
        total += CGEventSourceCounterForEventType(kCGEventSourceStateCombinedSessionState,types[i]);
    return total;
}

bool oc_escape(void) {
    return CGEventSourceKeyState(kCGEventSourceStateCombinedSessionState,53);
}

static NSDictionary *windowInfo(NSNumber *requested) {
    NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    if (![session[(__bridge NSString *)kCGSessionOnConsoleKey] boolValue] || [session[@"CGSSessionScreenIsLocked"] boolValue])
        return nil;
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly |
        kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary *w in windows) {
        if ([w[(__bridge NSString *)kCGWindowLayer] integerValue]!=0 || [w[(__bridge NSString *)kCGWindowAlpha] doubleValue]<=0) continue;
        NSNumber *wid=w[(__bridge NSString *)kCGWindowNumber], *pid=w[(__bridge NSString *)kCGWindowOwnerPID];
        if (requested && ![requested isEqual:wid]) continue;
        NSRunningApplication *app=[NSRunningApplication runningApplicationWithProcessIdentifier:pid.intValue];
        // CGWindowList is in front-to-back order. A headless shell has no AppKit event
        // loop to refresh NSWorkspace's cached frontmostApplication.
        if (!app) return nil;
        NSString *bundle=app.bundleIdentifier.lowercaseString ?: @"";
        return @{@"hwnd":wid,@"pid":pid,@"app":bundle,@"window":w[(__bridge NSString *)kCGWindowName] ?: @"",
                 @"bounds":w[(__bridge NSString *)kCGWindowBounds],@"stamp":@(inputStamp())};
    }
    return nil;
}

static BOOL same(NSDictionary *a, NSDictionary *b) {
    for (NSString *key in @[@"hwnd",@"pid",@"app",@"window"])
        if (![a[key] isEqual:b[key]]) return NO;
    return YES;
}

// Never substitute the whole display when the approved window cannot be isolated.
static CGImageRef capture(CGWindowID wid) {
    if (@available(macOS 14.0,*)) {
        dispatch_semaphore_t done=dispatch_semaphore_create(0);
        __block id image=nil;
        [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
            completionHandler:^(SCShareableContent *list, NSError *err) {
            for (SCWindow *w in list.windows) {
                if (w.windowID!=wid) continue;
                SCContentFilter *filter=[[SCContentFilter alloc] initWithDesktopIndependentWindow:w];
                SCStreamConfiguration *config=[SCStreamConfiguration new];
                CGFloat scale=MIN(1.5,1920/MAX(1,MAX(w.frame.size.width,w.frame.size.height)));
                config.width=MAX(1,w.frame.size.width*scale);
                config.height=MAX(1,w.frame.size.height*scale);
                config.showsCursor=NO;
                [SCScreenshotManager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef img, NSError *error) {
                    image=(__bridge id)img;
                    dispatch_semaphore_signal(done);
                }];
                return;
            }
            dispatch_semaphore_signal(done);
        }];
        if (dispatch_semaphore_wait(done,dispatch_time(DISPATCH_TIME_NOW,4*NSEC_PER_SEC))) return NULL;
        return CGImageRetain((__bridge CGImageRef)image);
    }
    return CGWindowListCreateImage(CGRectNull,kCGWindowListOptionIncludingWindow,wid,
        kCGWindowImageBoundsIgnoreFraming|kCGWindowImageNominalResolution);
}

static NSString *recognize(NSBitmapImageRep *bitmap) {
    VNRecognizeTextRequest *req=[VNRecognizeTextRequest new];
    req.recognitionLanguages=@[@"zh-Hans",@"en-US"];
    req.recognitionLevel=VNRequestTextRecognitionLevelAccurate;
    req.usesLanguageCorrection=NO;
    VNImageRequestHandler *handler=[[VNImageRequestHandler alloc] initWithCGImage:bitmap.CGImage options:@{}];
    if (![handler performRequests:@[req] error:nil]) return nil;
    NSMutableArray *lines=[NSMutableArray array];
    for (VNRecognizedTextObservation *line in req.results) {
        VNRecognizedText *text=[line topCandidates:1].firstObject;
        if (text.string) [lines addObject:text.string];
    }
    return [lines componentsJoinedByString:@"\n"];
}

static NSDictionary *sample(NSDictionary *q) {
    if (!CGPreflightScreenCaptureAccess()) return failure(@"请在系统设置 → 隐私与安全性 → 屏幕录制中允许 OpenCowork，重新打开后开始观察。");
    if (!same(q,windowInfo(nil))) return @{};
    CGImageRef image=capture([q[@"hwnd"] unsignedIntValue]);
    if (!image) return failure(@"无法截取当前窗口，请检查屏幕录制权限。");
    NSBitmapImageRep *bitmap=[[NSBitmapImageRep alloc] initWithCGImage:image];
    CGImageRelease(image);
    NSData *png=[bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    if (!png || !same(q,windowInfo(nil))) return @{};
    // Digest of the image for deduplication only.
    uint64_t hash=14695981039346656037ULL;
    const uint8_t *bytes=png.bytes;
    for (NSUInteger i=0;i<png.length;i++) hash=(hash^bytes[i])*1099511628211ULL;
    if ([q[@"hash"] isEqual:@(hash)]) return @{@"unchanged":@YES};
    NSString *text=recognize(bitmap);
    if (!text) return failure(@"Vision OCR failed");
    if (!same(q,windowInfo(nil))) return @{};
    return @{@"hash":@(hash),@"text":text,@"png":[png base64EncodedStringWithOptions:0]};
}

static id attr(AXUIElementRef el, NSString *key) {
    CFTypeRef v=NULL;
    if (AXUIElementCopyAttributeValue(el,(__bridge CFStringRef)key,&v)!=kAXErrorSuccess) return nil;
    return CFBridgingRelease(v);
}
static NSString *str(id v) {return [v isKindOfClass:NSString.class]?v:@"";}
static BOOL writable(AXUIElementRef el, CFStringRef key) {
    Boolean ok=false;
    return AXUIElementIsAttributeSettable(el,key,&ok)==kAXErrorSuccess && ok;
}
static BOOL rectFor(AXUIElementRef el,CGRect *r) {
    id pos=attr(el,@"AXPosition"), size=attr(el,@"AXSize");
    return pos && size && AXValueGetValue((__bridge AXValueRef)pos,kAXValueCGPointType,&r->origin)
        && AXValueGetValue((__bridge AXValueRef)size,kAXValueCGSizeType,&r->size);
}
typedef bool (*Guard)(void *);
static NSDictionary *accessWindow(NSDictionary *q,Guard guard,void *ctx) {
    if (!AXIsProcessTrusted()) return failure(@"请在系统设置 → 隐私与安全性 → 辅助功能中允许 OpenCowork。");
    NSDictionary *w=windowInfo(q[@"hwnd"]);
    if (!same(w,q) || ![q[@"window"] length]) return failure(@"Target window changed");
    CGRect bounds;
    if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)w[@"bounds"],&bounds)) return failure(@"Window bounds unavailable");
    id app=CFBridgingRelease(AXUIElementCreateApplication([q[@"pid"] intValue]));
    AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)app,1);
    id root=nil;
    for (id item in attr((__bridge AXUIElementRef)app,@"AXWindows")) {
        AXUIElementRef el=(__bridge AXUIElementRef)item;
        CGRect r;
        if (![attr(el,@"AXTitle") isEqual:q[@"window"]] || !rectFor(el,&r) ||
            fabs(r.origin.x-bounds.origin.x)>2 || fabs(r.origin.y-bounds.origin.y)>2 ||
            fabs(r.size.width-bounds.size.width)>2 || fabs(r.size.height-bounds.size.height)>2) continue;
        if (root) return failure(@"Ambiguous window");
        root=item;
    }
    if (!root) return failure(@"No matching accessible window");
    NSMutableArray *queue=[NSMutableArray arrayWithObject:root], *rows=[NSMutableArray array], *refs=[NSMutableArray array];
    NSMutableSet *visited=[NSMutableSet set];
    NSString *url=@"";
    double until=CACurrentMediaTime()+5;
    for (NSUInteger i=0;i<queue.count;i++) {
        if (queue.count>2500 || CACurrentMediaTime()>until) return failure(@"Accessibility tree too large or slow");
        id item=queue[i];
        if ([visited containsObject:item]) continue;
        [visited addObject:item];
        AXUIElementRef el=(__bridge AXUIElementRef)item;
        if ([attr(el,@"AXHidden") boolValue] || [attr(el,@"AXSubrole") isEqual:@"AXSecureTextField"]) continue;
        NSArray *children=attr(el,@"AXChildren");
        if (children) [queue addObjectsFromArray:children];
        NSString *role=str(attr(el,@"AXRole"));
        if ([role isEqual:@"AXWebArea"]) {
            id address=attr(el,@"AXURL");
            NSString *u=[address isKindOfClass:NSURL.class]?[address absoluteString]:str(address);
            if (!url.length && u.length) url=u;
        }
        CGRect rect;
        if (!rectFor(el,&rect) || !CGRectIntersectsRect(rect,bounds)) continue;
        NSString *name=str(attr(el,@"AXTitle"));
        if (!name.length) name=str(attr(el,@"AXDescription"));
        if (!name.length) name=str(attr(el,@"AXPlaceholderValue"));
        NSString *value=str(attr(el,@"AXValue"));
        BOOL label=[role isEqual:@"AXStaticText"];
        if (!name.length && label) name=value;
        if (!name.length) continue;
        NSMutableArray *actions=[NSMutableArray array];
        CFArrayRef names=NULL;
        AXUIElementCopyActionNames(el,&names);
        if ([CFBridgingRelease(names) containsObject:@"AXPress"]) [actions addObject:@"Invoke"];
        if (([role isEqual:@"AXTextField"]||[role isEqual:@"AXTextArea"]) && writable(el,kAXValueAttribute))
            [actions addObject:@"SetValue"];
        if (writable(el,kAXSelectedAttribute)) [actions addObject:@"Select"];
        [rows addObject:@{@"name":name,@"role":label?@"ControlType.Text":role,@"value":value,@"actions":actions,
          @"password":@NO,@"enabled":@([attr(el,@"AXEnabled") boolValue]),@"index":@(rows.count),
          @"x":@(rect.origin.x),@"y":@(rect.origin.y),@"width":@(rect.size.width),@"height":@(rect.size.height)}];
        [refs addObject:item];
    }
    if (!q[@"element"]) return @{@"elements":rows,@"window":@{@"title":q[@"window"]},@"url":url};
    NSDictionary *expected=q[@"element"];
    NSUInteger i=[expected[@"index"] unsignedIntegerValue];
    if (i>=rows.count || ![rows[i] isEqual:expected] || ![url isEqual:q[@"url"]] || !same(q,windowInfo(q[@"hwnd"])))
        return failure(@"Target control changed");
    NSDictionary *active=windowInfo(nil);
    if (!active || ([q[@"background"] boolValue] ? [active[@"hwnd"] isEqual:q[@"hwnd"]] :
        (!same(active,q) || ![active[@"stamp"] isEqual:q[@"stamp"]]))) return failure(@"User took control");
    AXUIElementRef el=(__bridge AXUIElementRef)refs[i];
    if (!guard || !guard(ctx)) return failure(@"Authorization expired");
    AXError status;
    if ([q[@"action"] isEqual:@"setValue"]) status=AXUIElementSetAttributeValue(el,kAXValueAttribute,(__bridge CFStringRef)q[@"value"]);
    else if ([q[@"action"] isEqual:@"select"]) status=AXUIElementSetAttributeValue(el,kAXSelectedAttribute,kCFBooleanTrue);
    else status=AXUIElementPerformAction(el,kAXPressAction);
    return status==kAXErrorSuccess?@{}:failure(@"Control did not accept action; check result");
}

char *oc_mac(const char *input, Guard guard, void *ctx) {
    @autoreleasepool {
        @try {
            NSDictionary *q=[NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:input length:strlen(input)] options:0 error:nil];
            NSString *op=q[@"op"];
            NSDictionary *res=nil;
            if ([op isEqual:@"permission"]) {
                BOOL ready=CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess();
                res=ready?@{}:failure(@"请允许 OpenCowork 录制屏幕，退出并重新打开应用。");
            } else if ([op isEqual:@"front"]) res=windowInfo(nil);
            else if ([op isEqual:@"sample"]) res=sample(q);
            else if ([op isEqual:@"access"]) {
                AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{(__bridge NSString *)kAXTrustedCheckOptionPrompt:@YES});
                res=@{};
            } else if ([op isEqual:@"controls"]) res=accessWindow(q,guard,ctx);
            NSData *data=[NSJSONSerialization dataWithJSONObject:res?:@{} options:0 error:nil];
            return strdup([[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] UTF8String]);
        } @catch (NSException *ex) { return strdup("{\"error\":\"macOS API failed\"}"); }
    }
}
void oc_release(char *ptr) {free(ptr);}

void oc_outline(double x,double y,double width,double height) {
    @autoreleasepool {
        NSApplication *app=[NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyProhibited];
        NSRect r=NSMakeRect(x,NSScreen.screens.firstObject.frame.size.height-y-height,width,height);
        NSPanel *panel=[[NSPanel alloc] initWithContentRect:r styleMask:NSWindowStyleMaskBorderless|NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
        panel.opaque=NO;
        panel.backgroundColor=NSColor.clearColor;
        panel.ignoresMouseEvents=YES;
        panel.level=NSFloatingWindowLevel;
        panel.contentView.wantsLayer=YES;
        panel.contentView.layer.borderColor=NSColor.systemGreenColor.CGColor;
        panel.contentView.layer.borderWidth=3;
        [panel orderFrontRegardless];
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:4]];
        [panel orderOut:nil];
    }
}
