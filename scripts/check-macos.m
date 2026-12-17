
// A generated image exercises the same recognition path without reading the runner's desktop.
#import "../crates/opencowork-shell/src/assistant/mac.m"
int main(void) {
    @autoreleasepool {
        NSBitmapImageRep *bitmap=[[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL
            pixelsWide:1000 pixelsHigh:180 bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES
            isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        [NSGraphicsContext saveGraphicsState];
        NSGraphicsContext.currentContext=[NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
        [NSColor.whiteColor setFill];
        NSRectFill(NSMakeRect(0,0,1000,180));
        [@"Project 78429 授权申请" drawAtPoint:NSMakePoint(45,55) withAttributes:@{
            NSFontAttributeName:[NSFont systemFontOfSize:60], NSForegroundColorAttributeName:NSColor.blackColor}];
        [NSGraphicsContext restoreGraphicsState];
        NSString *text=recognize(bitmap);
        NSLog(@"Vision test: %@",text);
        if (![text containsString:@"78429"]) return 1;
        NSDictionary *window=@{@"app":@"com.apple.safari",@"hwnd":@1,@"pid":@2,@"window":@"Project"};
        NSMutableDictionary *changed=window.mutableCopy;
        changed[@"pid"]=@3;
        if (!same(window,window) || same(window,changed)) return 2;
        char *response=oc_mac("{\"op\":\"invalid\"}",NULL,NULL);
        if (!response || strcmp(response,"{}")!=0) return 3;
        oc_release(response);
        return 0;
    }
}
