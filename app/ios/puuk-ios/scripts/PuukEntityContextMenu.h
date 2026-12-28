#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

// UIKit presents the UIButton's UIMenu and owns tracking of the original touch.
@interface PuukEntityContextMenu : NSObject
- (instancetype)initWithSource:(UIView *)source
                        button:(UIButton *)button
                       preview:(UIViewController *_Nullable (^)(CGFloat width))preview
                        opened:(void (^)(void))opened
                        closed:(void (^)(void))closed;
@property (nonatomic, copy, nullable) NSURL *dragURL;
@property (nonatomic, copy, nullable) NSString *libraryKey;
- (void)detach;
@end

NS_ASSUME_NONNULL_END
