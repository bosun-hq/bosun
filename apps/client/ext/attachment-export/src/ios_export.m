#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>

typedef void (*BosunExportReply)(uintptr_t context, int32_t status);

enum {
    BOSUN_EXPORT_FAILED = -1,
    BOSUN_EXPORT_CANCELLED = 0,
    BOSUN_EXPORT_COMPLETED = 1,
    BOSUN_EXPORT_BUSY = 2,
};

static BOOL bosunExportActive = NO;

@interface BosunExportCallback : NSObject
@property (nonatomic, assign) uintptr_t context;
@property (nonatomic, assign) BosunExportReply reply;
@property (nonatomic, assign) BOOL fired;
@end

@implementation BosunExportCallback

- (instancetype)initWithContext:(uintptr_t)context reply:(BosunExportReply)reply {
    self = [super init];
    if (self) {
        _context = context;
        _reply = reply;
        _fired = NO;
    }
    return self;
}

- (void)finishWithStatus:(int32_t)status {
    if (self.fired) {
        return;
    }
    self.fired = YES;
    bosunExportActive = NO;
    BosunExportReply reply = self.reply;
    uintptr_t context = self.context;
    self.reply = NULL;
    self.context = 0;
    if (reply) {
        reply(context, status);
    }
}

- (void)dealloc {
    if (!self.fired && self.reply) {
        BosunExportReply reply = self.reply;
        uintptr_t context = self.context;
        self.fired = YES;
        self.reply = NULL;
        self.context = 0;
        if ([NSThread isMainThread]) {
            bosunExportActive = NO;
        } else {
            dispatch_async(dispatch_get_main_queue(), ^{
                bosunExportActive = NO;
            });
        }
        reply(context, BOSUN_EXPORT_CANCELLED);
    }
}

@end

static UIViewController *topPresenter(void) {
    UIApplication *app = UIApplication.sharedApplication;
    if (!app) {
        return nil;
    }

    UIWindowScene *bestScene = nil;
    for (UIScene *scene in app.connectedScenes) {
        if (![scene isKindOfClass:UIWindowScene.class]) {
            continue;
        }
        UIWindowScene *windowScene = (UIWindowScene *)scene;
        if (windowScene.activationState == UISceneActivationStateForegroundActive) {
            bestScene = windowScene;
            break;
        }
        if (!bestScene && windowScene.activationState == UISceneActivationStateForegroundInactive) {
            bestScene = windowScene;
        }
    }
    if (!bestScene) {
        return nil;
    }

    UIWindow *keyWindow = nil;
    for (UIWindow *window in bestScene.windows) {
        if (window.isKeyWindow && window.rootViewController) {
            keyWindow = window;
            break;
        }
        if (!keyWindow && !window.isHidden && window.rootViewController) {
            keyWindow = window;
        }
    }
    if (!keyWindow) {
        return nil;
    }

    UIViewController *top = keyWindow.rootViewController;
    while (top.presentedViewController && !top.presentedViewController.isBeingDismissed) {
        top = top.presentedViewController;
    }
    if (!top || top.isBeingDismissed || top.presentedViewController != nil || !top.view.window) {
        return nil;
    }
    return top;
}

void bosun_ios_present_export_sheet(
    const uint8_t *pathBytes,
    size_t pathLen,
    uintptr_t context,
    BosunExportReply reply
) {
    if (!pathBytes || pathLen == 0 || !reply) {
        if (reply) {
            reply(context, BOSUN_EXPORT_FAILED);
        }
        return;
    }

    // Copy the UTF-8 path synchronously before dispatching so the Rust buffer need not outlive this call.
    NSString *path = [[NSString alloc] initWithBytes:pathBytes
                                              length:pathLen
                                            encoding:NSUTF8StringEncoding];
    if (!path || path.length == 0) {
        reply(context, BOSUN_EXPORT_FAILED);
        return;
    }

    dispatch_async(dispatch_get_main_queue(), ^{
        if (bosunExportActive) {
            reply(context, BOSUN_EXPORT_BUSY);
            return;
        }

        // Protect the staged file with complete iOS Data Protection while it exists in tmp.
        [[NSFileManager defaultManager]
            setAttributes:@{NSFileProtectionKey: NSFileProtectionComplete}
             ofItemAtPath:path
                    error:nil];

        UIViewController *presenter = topPresenter();
        if (!presenter) {
            reply(context, BOSUN_EXPORT_FAILED);
            return;
        }

        NSURL *fileURL = [NSURL fileURLWithPath:path isDirectory:NO];
        if (!fileURL) {
            reply(context, BOSUN_EXPORT_FAILED);
            return;
        }

        bosunExportActive = YES;
        BosunExportCallback *callback = [[BosunExportCallback alloc] initWithContext:context reply:reply];
        UIActivityViewController *activity = [[UIActivityViewController alloc] initWithActivityItems:@[fileURL]
                                                                               applicationActivities:nil];

        // Anchor popover presentation safely when running on iPad / compatibility mode.
        UIPopoverPresentationController *popover = activity.popoverPresentationController;
        if (popover) {
            popover.sourceView = presenter.view;
            CGRect bounds = presenter.view.bounds;
            popover.sourceRect = CGRectMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds), 1.0, 1.0);
            popover.permittedArrowDirections = 0;
        }

        activity.completionWithItemsHandler = ^(UIActivityType activityType,
                                                BOOL completed,
                                                NSArray *returnedItems,
                                                NSError *activityError) {
            (void)activityType;
            (void)returnedItems;
            int32_t status = activityError
                ? BOSUN_EXPORT_FAILED
                : (completed ? BOSUN_EXPORT_COMPLETED : BOSUN_EXPORT_CANCELLED);
            if ([NSThread isMainThread]) {
                [callback finishWithStatus:status];
            } else {
                dispatch_async(dispatch_get_main_queue(), ^{
                    [callback finishWithStatus:status];
                });
            }
        };

        [presenter presentViewController:activity animated:YES completion:nil];
    });
}
