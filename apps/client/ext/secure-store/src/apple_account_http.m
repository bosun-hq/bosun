#import <Foundation/Foundation.h>
#include <arpa/inet.h>

typedef void (*BosunAccountReply)(uintptr_t, int, const uint8_t *, size_t);
static const NSUInteger responseLimit = 256 * 1024;

@interface BosunAccountDelegate : NSObject <NSURLSessionDataDelegate>
@property(nonatomic) uintptr_t context;
@property(nonatomic) BosunAccountReply reply;
@property(nonatomic, strong) NSMutableData *body;
@property(nonatomic) BOOL tooLarge;
@property(nonatomic) NSUInteger limit;
@end

@implementation BosunAccountDelegate

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
        willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request
        completionHandler:(void (^)(NSURLRequest *))completion {
    completion(nil);
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task
        didReceiveData:(NSData *)data {
    if (data.length > self.limit - self.body.length) {
        self.tooLarge = YES;
        [task cancel];
        return;
    }
    [self.body appendData:data];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
        didCompleteWithError:(NSError *)error {
    int status = self.tooLarge ? 2 : 1;
    NSData *encoded = nil;
    if (!error && !self.tooLarge && [task.response isKindOfClass:NSHTTPURLResponse.class]) {
        NSHTTPURLResponse *response = (NSHTTPURLResponse *)task.response;
        NSMutableArray *headers = [NSMutableArray array];
        for (NSString *name in response.allHeaderFields) {
            [headers addObject:@[name, [response.allHeaderFields[name] description]]];
        }
        encoded = [NSJSONSerialization dataWithJSONObject:@{
            @"status": @(response.statusCode),
            @"headers": headers,
            @"body": [self.body base64EncodedStringWithOptions:0],
        } options:0 error:nil];
        if (encoded) status = 0;
    }
    self.reply(self.context, status, encoded.bytes, encoded.length);
    [session finishTasksAndInvalidate];
}

@end

void *bosun_apple_account_http_start(const uint8_t *data, size_t length, uintptr_t context, BosunAccountReply reply) {
    @autoreleasepool {
        NSDictionary *input = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:data length:length]
            options:0 error:nil];
        NSString *url = input[@"url"];
        NSURLComponents *target = url ? [NSURLComponents componentsWithString:url] : nil;
        NSString *scheme = target.scheme.lowercaseString;
        NSString *host = target.host.lowercaseString;
        struct in_addr ipv4;
        BOOL loopback = [host isEqualToString:@"localhost"] || [host isEqualToString:@"[::1]"] ||
            [host isEqualToString:@"::1"] ||
            (host.length && inet_pton(AF_INET, host.UTF8String, &ipv4) == 1 && (ntohl(ipv4.s_addr) >> 24) == 127);
        if (!host.length || !target.URL || target.user || target.password || target.fragment ||
            !([scheme isEqualToString:@"https"] || (loopback && [scheme isEqualToString:@"http"]))) {
            reply(context, 1, NULL, 0);
            return NULL;
        }
        BOOL publish = [input[@"publish"] boolValue];
        BOOL upload = publish && [input[@"method"] isEqualToString:@"PUT"];
        if (publish) {
            NSString *path = target.path;
            BOOL api = [host isEqualToString:@"here.now"] && !target.query &&
                [input[@"method"] isEqualToString:@"POST"] &&
                [path rangeOfString:@"^/api/v1/publish(/[a-z0-9-]+/(finalize|uploads/refresh))?$"
                    options:NSRegularExpressionSearch].location != NSNotFound;
            BOOL storage = upload && host.length > @".r2.cloudflarestorage.com".length &&
                [host hasSuffix:@".r2.cloudflarestorage.com"];
            if (![scheme isEqualToString:@"https"] || target.port || (!api && !storage)) {
                reply(context, 1, NULL, 0);
                return NULL;
            }
            for (NSArray *header in input[@"headers"]) {
                NSString *name = [header count] == 2 ? [header[0] lowercaseString] : @"";
                if (![name isEqualToString:@"content-type"] &&
                    (!api || (![name isEqualToString:@"authorization"] && ![name isEqualToString:@"x-herenow-client"]))) {
                    reply(context, 1, NULL, 0);
                    return NULL;
                }
            }
        }
        NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:target.URL];
        request.HTTPMethod = input[@"method"];
        request.HTTPShouldHandleCookies = NO;
        for (NSArray<NSString *> *header in input[@"headers"]) {
            [request setValue:header[1] forHTTPHeaderField:header[0]];
        }
        if (upload) request.HTTPBody = [[NSData alloc] initWithBase64EncodedString:input[@"body"] options:0];
        else if (input[@"body"] != NSNull.null) request.HTTPBody = [input[@"body"] dataUsingEncoding:NSUTF8StringEncoding];

        NSURLSessionConfiguration *configuration = NSURLSessionConfiguration.ephemeralSessionConfiguration;
        configuration.HTTPCookieStorage = nil;
        configuration.HTTPShouldSetCookies = NO;
        configuration.HTTPCookieAcceptPolicy = NSHTTPCookieAcceptPolicyNever;
        configuration.URLCredentialStorage = nil;
        configuration.timeoutIntervalForRequest = 30;
        configuration.timeoutIntervalForResource = 30;

        BosunAccountDelegate *delegate = [BosunAccountDelegate new];
        delegate.context = context;
        delegate.reply = reply;
        delegate.body = [NSMutableData data];
        delegate.limit = publish ? 8 * 1024 * 1024 : responseLimit;
        NSURLSession *session = [NSURLSession sessionWithConfiguration:configuration delegate:delegate delegateQueue:nil];
        [[session dataTaskWithRequest:request] resume];
        return (__bridge_retained void *)session;
    }
}

void bosun_apple_account_http_cancel(void *handle) {
    @autoreleasepool {
        NSURLSession *session = (__bridge_transfer NSURLSession *)handle;
        [session invalidateAndCancel];
    }
}
