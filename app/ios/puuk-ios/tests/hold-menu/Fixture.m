#import <UIKit/UIKit.h>
#import "PuukTrackContextMenu.h"
#import "PuukMenuPreview.h"

@interface Scene : UIResponder <UIWindowSceneDelegate>
@property (nonatomic, strong) UIWindow *window;
@property (nonatomic, strong) PuukTrackContextMenu *trackMenu;
@end

@implementation Scene
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options
{
    self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    UIViewController *controller = [UIViewController new];
    self.window.rootViewController = controller;
    [self.window makeKeyAndVisible];
    UIView *root = controller.view;
    root.backgroundColor = UIColor.systemBackgroundColor;
    UIScrollView *list = [[UIScrollView alloc] initWithFrame:root.bounds];
    list.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    list.contentSize = CGSizeMake(root.bounds.size.width, root.bounds.size.height * 2);
    [root addSubview:list];
    NSArray *args = NSProcessInfo.processInfo.arguments;
    CGFloat rowY = [args containsObject:@"-bottomRow"] ? root.bounds.size.height - 138 : 180;
    UILabel *row = [[UILabel alloc] initWithFrame:CGRectMake(12, rowY, root.bounds.size.width - 80, 68)];
    row.text = @"Track";
    row.accessibilityIdentifier = @"track-row";
    row.isAccessibilityElement = YES;
    row.userInteractionEnabled = YES;
    [list addSubview:row];
    UILabel *result = [[UILabel alloc] initWithFrame:CGRectMake(16, 72, 300, 60)];
    result.accessibilityIdentifier = @"result";
    result.text = @"Ready";
    [root addSubview:result];
    UITextField *field = [[UITextField alloc] initWithFrame:CGRectMake(root.bounds.size.width - 64, rowY, 60, 68)];
    field.accessibilityIdentifier = @"target";
    field.borderStyle = UITextBorderStyleRoundedRect;
    [root addSubview:field];
    UIButton *button = [UIButton new];
    button.userInteractionEnabled = NO;
    [row addSubview:button];
    __block NSInteger selectedCount = 0;
    NSMutableArray *actions = [NSMutableArray array];
    for (NSString *title in @[@"Share", @"Queue", @"Edit", @"Album", @"Artist"]) {
        [actions addObject:[UIAction actionWithTitle:title image:nil identifier:title handler:^(UIAction *action) {
            result.text = action.title;
            result.accessibilityValue = @(++selectedCount).stringValue;
        }]];
    }
    button.menu = [UIMenu menuWithChildren:actions];
    UILabel *opened = [[UILabel alloc] initWithFrame:CGRectMake(16, 130, 100, 34)];
    opened.accessibilityIdentifier = @"opened";
    opened.text = @"0";
    [root addSubview:opened];
    UILabel *closed = [[UILabel alloc] initWithFrame:CGRectMake(120, 130, 80, 34)];
    closed.accessibilityIdentifier = @"closed";
    closed.text = @"0";
    [root addSubview:closed];
    UILabel *previewWidth = [[UILabel alloc] initWithFrame:CGRectMake(204, 130, 100, 34)];
    previewWidth.accessibilityIdentifier = @"preview-width";
    previewWidth.text = @"0";
    [root addSubview:previewWidth];
    __block NSInteger presentations = 0;
    __block NSInteger dismissals = 0;
    self.trackMenu = [[PuukTrackContextMenu alloc] initWithSource:row button:button preview:^UIViewController *(CGFloat width) {
        previewWidth.text = [NSString stringWithFormat:@"%.0f", width];
        return PuukCreateMenuPreview(@"Track", @"Singer", @"Album name", @"music.note", nil, width);
    } opened:^{ opened.text = @(++presentations).stringValue; } closed:^{ closed.text = @(++dismissals).stringValue; }];
    if (![args containsObject:@"-noLink"]) self.trackMenu.dragURL = [NSURL URLWithString:@"https://web.puuk.fun/track/12345678-1234-4234-8234-123456789abc"];
}
@end

@interface App : UIResponder <UIApplicationDelegate>
@end
@implementation App
- (UISceneConfiguration *)application:(UIApplication *)application
      configurationForConnectingSceneSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options
{
    UISceneConfiguration *config = [[UISceneConfiguration alloc] initWithName:nil sessionRole:session.role];
    config.delegateClass = Scene.class;
    return config;
}
@end

int main(int argc, char **argv)
{
    @autoreleasepool { return UIApplicationMain(argc, argv, nil, NSStringFromClass(App.class)); }
}
