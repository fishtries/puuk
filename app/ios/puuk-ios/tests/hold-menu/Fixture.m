#import <UIKit/UIKit.h>
#import "PuukEntityContextMenu.h"
#import "PuukLibraryDrop.h"
#import "PuukMenuPreview.h"

@interface Scene : UIResponder <UIWindowSceneDelegate>
@property (nonatomic, strong) UIWindow *window;
@property (nonatomic, strong) PuukEntityContextMenu *trackMenu;
@property (nonatomic, strong) PuukLibraryDrop *libraryDrop;
@property (nonatomic, strong) NSMutableArray<PuukEntityContextMenu *> *collectionMenus;
@end

@implementation Scene
- (void)addCollection:(NSString *)title subtitle:(NSString *)subtitle symbol:(NSString *)symbol
                  url:(NSString *)url frame:(CGRect)frame inList:(UIView *)list result:(UILabel *)result
{
    UILabel *card = [[UILabel alloc] initWithFrame:frame];
    card.accessibilityIdentifier = title.lowercaseString;
    card.userInteractionEnabled = YES;
    card.text = title;
    card.textAlignment = NSTextAlignmentCenter;
    card.backgroundColor = UIColor.secondarySystemBackgroundColor;
    card.layer.cornerRadius = 16;
    card.clipsToBounds = YES;
    [list addSubview:card];

    UIButton *button = [UIButton new];
    button.userInteractionEnabled = NO;
    [card addSubview:button];
    NSMutableArray *actions = [NSMutableArray array];
    NSArray *commands = url ? @[@"Open", @"Share"] : @[@"Open", @"Edit", @"Delete"];
    for (NSString *command in commands) {
        [actions addObject:[UIAction actionWithTitle:command image:nil identifier:nil handler:^(UIAction *action) {
            result.text = [NSString stringWithFormat:@"%@ %@", action.title, title];
        }]];
    }
    button.menu = [UIMenu menuWithChildren:actions];
    PuukEntityContextMenu *menu = [[PuukEntityContextMenu alloc] initWithSource:card button:button
        preview:^UIViewController *(CGFloat width) {
            return PuukCreateMenuPreview(title, subtitle, nil, symbol, nil, width);
        } opened:^{} closed:^{}];
    if (url) menu.dragURL = [NSURL URLWithString:url];
    [self.collectionMenus addObject:menu];
}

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
    UILabel *result = [[UILabel alloc] initWithFrame:CGRectMake(16, 72, 300, 60)];
    result.accessibilityIdentifier = @"result";
    result.text = @"Ready";
    [root addSubview:result];
    if ([args containsObject:@"-library"]) {
        self.collectionMenus = [NSMutableArray array];
        self.libraryDrop = [[PuukLibraryDrop alloc] initWithView:root
            notify:^(NSString *phase, NSString *key, CGPoint point) {
                if (![phase isEqual:@"drop"]) return;
                result.text = [(point.y > 260 ? @"Unpinned " : @"Dropped ") stringByAppendingString:key];
            }];
        self.libraryDrop.rowEnds = @[@260];
        self.libraryDrop.canUnpin = YES;
        CGFloat side = floor((root.bounds.size.width - 52) / 2);
        [self addCollection:@"Playlist" subtitle:@"7 tracks" symbol:@"music.note.list" url:nil
                      frame:CGRectMake(20, 180, side, 72) inList:list result:result];
        self.collectionMenus.lastObject.libraryKey = @"playlist-test";
        return;
    }
    UITextField *field = [[UITextField alloc] initWithFrame:CGRectMake(root.bounds.size.width - 64, rowY, 60, 68)];
    field.accessibilityIdentifier = @"target";
    field.borderStyle = UITextBorderStyleRoundedRect;
    [root addSubview:field];
    if ([args containsObject:@"-collections"]) {
        self.collectionMenus = [NSMutableArray array];
        CGFloat side = floor((root.bounds.size.width - 52) / 2);
        CGFloat bottom = root.bounds.size.height - 60 - side;
        field.frame = CGRectMake(20, (180 + side + bottom) / 2 - 34, root.bounds.size.width - 40, 68);
        [self addCollection:@"Album" subtitle:@"Studio recording" symbol:@"opticaldisc"
                        url:@"https://web.puuk.fun/album/42"
                      frame:CGRectMake(20, 180, side, side) inList:list result:result];
        [self addCollection:@"Artist" subtitle:@"12 tracks" symbol:@"music.mic"
                        url:@"https://web.puuk.fun/artist/art_0123456789abcdef0123456789abcdef"
                      frame:CGRectMake(32 + side, 180, side, side) inList:list result:result];
        [self addCollection:@"Playlist" subtitle:@"7 tracks" symbol:@"music.note.list" url:nil
                      frame:CGRectMake(20, bottom, side, side) inList:list result:result];
        return;
    }
    UILabel *row = [[UILabel alloc] initWithFrame:CGRectMake(12, rowY, root.bounds.size.width - 80, 68)];
    row.text = @"Track";
    row.accessibilityIdentifier = @"track-row";
    row.isAccessibilityElement = YES;
    row.userInteractionEnabled = YES;
    [list addSubview:row];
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
    self.trackMenu = [[PuukEntityContextMenu alloc] initWithSource:row button:button preview:^UIViewController *(CGFloat width) {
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
