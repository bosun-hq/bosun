#import <UIKit/UIKit.h>
#import <objc/runtime.h>

static char coverKey;

static void setSceneCover(NSNotification *notification, BOOL enabled) {
    UIWindowScene *scene = notification.object;
    if (![scene isKindOfClass:UIWindowScene.class]) {
        return;
    }
    for (UIWindow *window in scene.windows) {
        UIView *cover = objc_getAssociatedObject(window, &coverKey);
        if (enabled && !cover) {
            cover = [[UIView alloc] initWithFrame:window.bounds];
            cover.backgroundColor = UIColor.systemBackgroundColor;
            cover.opaque = YES;
            cover.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
            [window addSubview:cover];
            objc_setAssociatedObject(window, &coverKey, cover, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        } else if (!enabled && cover) {
            [cover removeFromSuperview];
            objc_setAssociatedObject(window, &coverKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        }
    }
}

void bosun_install_ios_snapshot_cover(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        // UIKit delivers scene lifecycle events on the main thread. Update synchronously before its snapshot.
        [center addObserverForName:UISceneWillDeactivateNotification object:nil queue:nil
                        usingBlock:^(NSNotification *note) { setSceneCover(note, YES); }];
        [center addObserverForName:UISceneDidEnterBackgroundNotification object:nil queue:nil
                        usingBlock:^(NSNotification *note) { setSceneCover(note, YES); }];
        [center addObserverForName:UISceneDidActivateNotification object:nil queue:nil
                        usingBlock:^(NSNotification *note) { setSceneCover(note, NO); }];
    });
}
