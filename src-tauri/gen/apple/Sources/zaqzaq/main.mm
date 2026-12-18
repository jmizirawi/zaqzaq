#include "bindings/bindings.h"

#import <UIKit/UIKit.h>
#import <objc/runtime.h>

// ---------------------------------------------------------------------------
// UIScene lifecycle adapter.
//
// Apps built with the iOS 27 SDK are killed at launch on iOS 27 unless they
// adopt the UIScene lifecycle (UIKit traps in
// _UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption). Tauri 2's
// windowing library (tao 0.34) still uses the app-delegate-only lifecycle;
// scene support only lands in tao 0.38 / Tauri 3.
//
// Info.ios.plist declares a UIApplicationSceneManifest pointing at
// ZaqzaqSceneDelegate below, which:
//   - attaches the UIWindow tao creates in didFinishLaunching to the scene
//     (a window without a scene is never shown under the scene lifecycle);
//   - forwards URLs (zaqzaq:// sign-in redirects), user activities and
//     foreground/background transitions to tao's app delegate, which UIKit
//     no longer calls directly once scenes are adopted.
// Remove this once the app is on a Tauri release with scene support.
// ---------------------------------------------------------------------------

static UIWindowScene *gScene;
static NSMutableArray<UIWindow *> *gPendingWindows;
static IMP gOriginalMakeKeyAndVisible;

static void ZQAttach(UIWindow *window) {
    if (!gScene || window.windowScene == gScene) {
        return;
    }
    UIView *view = window.rootViewController.view;
    window.windowScene = gScene;
    // tao sized the window and measured its scale factor while it had no
    // scene (scale 1). Re-apply the scene's geometry and the screen scale so
    // tao re-emits ScaleFactorChanged/Resized and Tauri resizes the webview.
    window.frame = gScene.coordinateSpace.bounds;
    view.frame = window.bounds;
    view.contentScaleFactor = gScene.screen.scale;
    // The webview was created inside tao's view while that view was still
    // 0x0 (it only gets laid out once its window has a scene), so autoresizing
    // scaled it to a sliver. Make it fill the view and track it from here on.
    for (UIView *subview in view.subviews) {
        if ([subview isKindOfClass:NSClassFromString(@"WKWebView")]) {
            subview.frame = view.bounds;
            subview.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        }
    }
    [view setNeedsLayout];
    [view layoutIfNeeded];
}

// tao calls -makeKeyAndVisible on its window during didFinishLaunching, before
// any scene exists. Park it until the scene connects.
static void ZQMakeKeyAndVisible(UIWindow *self, SEL _cmd) {
    if (!self.windowScene) {
        if (gScene) {
            ZQAttach(self);
        } else if (![gPendingWindows containsObject:self]) {
            [gPendingWindows addObject:self];
        }
    }
    ((void (*)(id, SEL))gOriginalMakeKeyAndVisible)(self, _cmd);
}

static void ZQInstallWindowHook(void) {
    gPendingWindows = [NSMutableArray array];
    Method m = class_getInstanceMethod([UIWindow class], @selector(makeKeyAndVisible));
    gOriginalMakeKeyAndVisible = method_setImplementation(m, (IMP)ZQMakeKeyAndVisible);
}

static id<UIApplicationDelegate> ZQAppDelegate(void) {
    return UIApplication.sharedApplication.delegate;
}

@interface ZaqzaqSceneDelegate : UIResponder <UIWindowSceneDelegate>
@property (strong, nonatomic) UIWindow *window;
@end

@implementation ZaqzaqSceneDelegate

- (void)scene:(UIScene *)scene
    willConnectToSession:(UISceneSession *)session
                 options:(UISceneConnectionOptions *)connectionOptions {
    if (![scene isKindOfClass:[UIWindowScene class]]) {
        return;
    }
    gScene = (UIWindowScene *)scene;
    for (UIWindow *window in [gPendingWindows copy]) {
        ZQAttach(window);
        [window makeKeyAndVisible];
        self.window = window;
    }
    [gPendingWindows removeAllObjects];

    // Cold launch from a zaqzaq:// link or a universal link.
    if (connectionOptions.URLContexts.count > 0) {
        [self scene:scene openURLContexts:connectionOptions.URLContexts];
    }
    for (NSUserActivity *activity in connectionOptions.userActivities) {
        [self scene:scene continueUserActivity:activity];
    }
}

- (void)scene:(UIScene *)scene openURLContexts:(NSSet<UIOpenURLContext *> *)URLContexts {
    id<UIApplicationDelegate> delegate = ZQAppDelegate();
    if (![delegate respondsToSelector:@selector(application:openURL:options:)]) {
        return;
    }
    for (UIOpenURLContext *context in URLContexts) {
        [delegate application:UIApplication.sharedApplication openURL:context.URL options:@{}];
    }
}

- (void)scene:(UIScene *)scene continueUserActivity:(NSUserActivity *)userActivity {
    id<UIApplicationDelegate> delegate = ZQAppDelegate();
    if ([delegate respondsToSelector:@selector(application:continueUserActivity:restorationHandler:)]) {
        [delegate application:UIApplication.sharedApplication
            continueUserActivity:userActivity
              restorationHandler:^(NSArray<id<UIUserActivityRestoring>> *objects){
              }];
    }
}

- (void)sceneDidBecomeActive:(UIScene *)scene {
    id<UIApplicationDelegate> delegate = ZQAppDelegate();
    if ([delegate respondsToSelector:@selector(applicationDidBecomeActive:)]) {
        [delegate applicationDidBecomeActive:UIApplication.sharedApplication];
    }
}

- (void)sceneWillResignActive:(UIScene *)scene {
    id<UIApplicationDelegate> delegate = ZQAppDelegate();
    if ([delegate respondsToSelector:@selector(applicationWillResignActive:)]) {
        [delegate applicationWillResignActive:UIApplication.sharedApplication];
    }
}

- (void)sceneWillEnterForeground:(UIScene *)scene {
    id<UIApplicationDelegate> delegate = ZQAppDelegate();
    if ([delegate respondsToSelector:@selector(applicationWillEnterForeground:)]) {
        [delegate applicationWillEnterForeground:UIApplication.sharedApplication];
    }
}

- (void)sceneDidEnterBackground:(UIScene *)scene {
    id<UIApplicationDelegate> delegate = ZQAppDelegate();
    if ([delegate respondsToSelector:@selector(applicationDidEnterBackground:)]) {
        [delegate applicationDidEnterBackground:UIApplication.sharedApplication];
    }
}

@end

int main(int argc, char * argv[]) {
	@autoreleasepool {
		ZQInstallWindowHook();
	}
	ffi::start_app();
	return 0;
}
