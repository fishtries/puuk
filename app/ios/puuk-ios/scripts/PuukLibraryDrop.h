#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

// A single destination lives on the viewport. The source cell may be recycled
// while the user scrolls back to the pins with the drag still in progress.
@interface PuukLibraryDrop : NSObject <UIDropInteractionDelegate>
- (instancetype)initWithView:(UIView *)view
                      notify:(void (^)(NSString *phase, NSString *key, CGPoint point))notify;
@property (nonatomic, copy) NSArray<NSNumber *> *rowEnds;
@property (nonatomic) BOOL canUnpin;
@property (nonatomic) CGFloat bottomInset;
+ (BOOL)prepareSession:(id<UIDragSession>)session from:(UIView *)source key:(NSString *)key;
- (void)detach;
@end

NS_ASSUME_NONNULL_END
