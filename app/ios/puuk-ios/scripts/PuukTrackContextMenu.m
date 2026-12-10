#import "PuukTrackContextMenu.h"
#import <objc/runtime.h>

// A menu configuration or drag item owns its lift for the duration of the gesture.
// Either interaction can ask for it first.
static char PuukLiftKey;

@interface PuukTrackContextMenu () <UIContextMenuInteractionDelegate, UIDragInteractionDelegate>
@end

@implementation PuukTrackContextMenu {
    __weak UIView *_source;
    __weak UIButton *_button;
    UIContextMenuInteraction *_menuInteraction;
    UIDragInteraction *_dragInteraction;
    __weak UIContextMenuConfiguration *_configuration;
    __weak UIDragItem *_dragItem;
    UIViewController *(^_preview)(CGFloat);
    void (^_opened)(void);
    void (^_closed)(void);
    BOOL _visible;
}

- (instancetype)initWithSource:(UIView *)source button:(UIButton *)button
                       preview:(UIViewController *(^)(CGFloat))preview
                        opened:(void (^)(void))opened closed:(void (^)(void))closed
{
    if ((self = [super init])) {
        _source = source;
        _button = button;
        _preview = [preview copy];
        _opened = [opened copy];
        _closed = [closed copy];
        _menuInteraction = [[UIContextMenuInteraction alloc] initWithDelegate:self];
        [source addInteraction:_menuInteraction];
    }
    return self;
}

- (void)setDragURL:(NSURL *)url
{
    if (_dragURL == url || [_dragURL isEqual:url]) return;
    if (_dragURL) {
        [_menuInteraction dismissMenu];
        _configuration = nil;
        _dragItem = nil;
        [self menuDidClose];
    }
    _dragURL = [url copy];
    if (url && !_dragInteraction) {
        _dragInteraction = [[UIDragInteraction alloc] initWithDelegate:self];
        _dragInteraction.enabled = YES;
        [_source addInteraction:_dragInteraction];
    } else if (!url && _dragInteraction) {
        [_source removeInteraction:_dragInteraction];
        _dragInteraction = nil;
        _dragItem = nil;
    }
}

- (void)detach
{
    self.dragURL = nil;
    [_menuInteraction dismissMenu];
    [_source removeInteraction:_menuInteraction];
    _menuInteraction = nil;
    _configuration = nil;
    [self menuDidClose];
}

- (void)menuDidClose
{
    if (_visible) {
        _visible = NO;
        _closed();
    }
}

- (UITargetedDragPreview *)liftAtPoint:(CGPoint)point
{
    UIView *source = _source;
    UIWindow *window = source.window;
    if (!window) return nil;

    CGRect safe = UIEdgeInsetsInsetRect(window.bounds, window.safeAreaInsets);
    CGFloat width = CGRectGetWidth(safe);
    if (width <= 0) return nil;
    UIViewController *controller = _preview(width);
    if (!controller || controller.preferredContentSize.height <= 0) return nil;
    UIView *card = controller.view;
    card.bounds = (CGRect){CGPointZero, controller.preferredContentSize};
    [card layoutIfNeeded];

    // The lift is offscreen. Draw its artwork and labels before UIKit snapshots it.
    UIGraphicsImageRendererFormat *format = [UIGraphicsImageRendererFormat preferredFormat];
    format.scale = window.traitCollection.displayScale;
    UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:card.bounds.size format:format];
    UIImage *image = [renderer imageWithActions:^(UIGraphicsImageRendererContext *context) {
        [card.layer renderInContext:context.CGContext];
    }];
    UIImageView *snapshot = [[UIImageView alloc] initWithImage:image];

    CGPoint center = [source convertPoint:point toView:window];
    CGFloat halfWidth = CGRectGetWidth(card.bounds) / 2;
    center.x = MAX(CGRectGetMinX(safe) + halfWidth, MIN(center.x, CGRectGetMaxX(safe) - halfWidth));
    UIDragPreviewParameters *parameters = [UIDragPreviewParameters new];
    parameters.backgroundColor = UIColor.clearColor;
    parameters.visiblePath = [UIBezierPath bezierPathWithRoundedRect:card.bounds cornerRadius:card.layer.cornerRadius];
    UIDragPreviewTarget *target = [[UIDragPreviewTarget alloc] initWithContainer:window center:center];
    return [[UITargetedDragPreview alloc] initWithView:snapshot parameters:parameters target:target];
}

- (UIContextMenuConfiguration *)contextMenuInteraction:(UIContextMenuInteraction *)interaction
                      configurationForMenuAtLocation:(CGPoint)location
{
    UIMenu *menu = _button.menu;
    if (!menu.children.count) return nil;
    UIContextMenuConfiguration *configuration = [UIContextMenuConfiguration configurationWithIdentifier:_dragURL
        previewProvider:nil actionProvider:^UIMenu *(NSArray<UIMenuElement *> *suggestedActions) { return menu; }];
    UIDragItem *item = _dragItem;
    UITargetedPreview *lift = [item.localObject isEqual:_dragURL] ? objc_getAssociatedObject(item, &PuukLiftKey) : nil;
    objc_setAssociatedObject(configuration, &PuukLiftKey, lift ?: [self liftAtPoint:location], OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    _configuration = configuration;
    return configuration;
}

- (UITargetedPreview *)contextMenuInteraction:(UIContextMenuInteraction *)interaction
                                configuration:(UIContextMenuConfiguration *)configuration
        highlightPreviewForItemWithIdentifier:(id<NSCopying>)identifier
{
    return objc_getAssociatedObject(configuration, &PuukLiftKey);
}

- (void)contextMenuInteraction:(UIContextMenuInteraction *)interaction
   willDisplayMenuForConfiguration:(UIContextMenuConfiguration *)configuration
              animator:(id<UIContextMenuInteractionAnimating>)animator
{
    if (interaction != _menuInteraction) return;
    _visible = YES;
    _opened();
}

- (void)contextMenuInteraction:(UIContextMenuInteraction *)interaction
       willEndForConfiguration:(UIContextMenuConfiguration *)configuration
                      animator:(id<UIContextMenuInteractionAnimating>)animator
{
    if (configuration != _configuration) return;
    _configuration = nil;
    [self menuDidClose];
}

- (NSArray<UIDragItem *> *)dragInteraction:(UIDragInteraction *)interaction
                  itemsForBeginningSession:(id<UIDragSession>)session
{
    NSURL *url = _dragURL;
    if (!url || interaction != _dragInteraction) return @[];
    NSItemProvider *provider = [[NSItemProvider alloc] initWithObject:url];
    [provider registerObject:url.absoluteString visibility:NSItemProviderRepresentationVisibilityAll];
    UIDragItem *item = [[UIDragItem alloc] initWithItemProvider:provider];
    item.localObject = url;
    UIContextMenuConfiguration *configuration = _configuration;
    UITargetedPreview *lift = [url isEqual:configuration.identifier] ? objc_getAssociatedObject(configuration, &PuukLiftKey) : nil;
    objc_setAssociatedObject(item, &PuukLiftKey, lift ?: [self liftAtPoint:[session locationInView:_source]], OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    _dragItem = item;
    return @[item];
}

- (UITargetedDragPreview *)dragInteraction:(UIDragInteraction *)interaction
                     previewForLiftingItem:(UIDragItem *)item session:(id<UIDragSession>)session
{
    return objc_getAssociatedObject(item, &PuukLiftKey);
}

- (BOOL)dragInteraction:(UIDragInteraction *)interaction sessionAllowsMoveOperation:(id<UIDragSession>)session
{
    return NO;
}

- (void)dragInteraction:(UIDragInteraction *)interaction session:(id<UIDragSession>)session
    didEndWithOperation:(UIDropOperation)operation
{
    UIDragItem *item = _dragItem;
    if (item && [session.items containsObject:item]) _dragItem = nil;
}
@end
