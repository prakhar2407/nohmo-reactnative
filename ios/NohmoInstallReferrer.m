#import <React/RCTBridgeModule.h>
#import <UIKit/UIKit.h>

// Finds the Nohmo click token on the clipboard. The page behind a Nohmo Link writes
// "nohmo_click:<uuid> …" there when the user taps through to the App
// Store; the App Store itself passes nothing on.
@interface NohmoInstallReferrer : NSObject <RCTBridgeModule>
@end

@implementation NohmoInstallReferrer

RCT_EXPORT_MODULE()

// Whether the clipboard looks like it holds our token. Never prompts.
RCT_EXPORT_METHOD(hasClickToken:(RCTPromiseResolveBlock)resolve
                  hasClickTokenRejecter:(RCTPromiseRejectBlock)reject)
{
  // iOS 16+ asks the user for permission when an app reads the clipboard, whoever put the
  // text there. What kind of things it contains can be asked without a prompt. The Nohmo
  // page writes "nohmo_click:<uuid> https://www.nohmo.in noreply@nohmo.in": a link and an
  // email address together, which a link or a message the user copied rarely has.
  // Checked on iOS 26.
  UIPasteboard *board = [UIPasteboard generalPasteboard];
  if (@available(iOS 16.0, *)) {
    NSSet *patterns = [NSSet setWithObjects:UIPasteboardDetectionPatternProbableWebURL,
                                            UIPasteboardDetectionPatternEmailAddress, nil];
    [board detectPatternsForPatterns:patterns
                   completionHandler:^(NSSet<UIPasteboardDetectionPattern> *found, NSError *error) {
      resolve(@([patterns isSubsetOfSet:found ?: [NSSet set]]));
    }];
  } else {
    // Before iOS 16 a read shows a short banner at most, never a question.
    resolve(@(board.hasStrings));
  }
}

// Reads the token. On iOS 16+ this is what shows the permission prompt.
RCT_EXPORT_METHOD(getReferrer:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  // Not on the main queue: the read blocks until the user answers the prompt, and the
  // app's first screen would be frozen behind it.
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    UIPasteboard *board = [UIPasteboard generalPasteboard];
    NSString *value = board.hasStrings ? board.string : nil;
    NSString *prefix = @"nohmo_click:";
    if (![value hasPrefix:prefix]) { resolve(@""); return; }

    NSString *rest = [value substringFromIndex:prefix.length];
    NSString *clickId = [rest componentsSeparatedByCharactersInSet:
        [NSCharacterSet whitespaceAndNewlineCharacterSet]].firstObject;
    // items = @[] fully empties the clipboard; .string = @"" would leave an empty item.
    board.items = @[];
    // Same query-string shape as the Android referrer.
    resolve([@"nohmo_click=" stringByAppendingString:clickId]);
  });
}

@end
