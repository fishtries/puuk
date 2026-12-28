#import "PuukEntityContextMenu.h"
#import "PuukLibraryDrop.h"
#import <objc/runtime.h>

// Either interaction can request the artwork first. Render once per gesture.
static char PuukLiftKey;
static const CGFloat PuukPreviewMaxWidth = 360;
static const CGFloat PuukPreviewHorizontalInset = 16;
static const CGFloat PuukRowCornerRadius = 12;

@interface PuukEntityContextMenu () <UIContextMenuInteractionDelegate, UIDragInteractionDelegate>
@end

@implementation PuukEntityContextMenu {
    __weak UIView *_source;
    __weak UIButton *_button;
    UIContextMenuInteraction *_menuInteraction;
    UIDragInteraction *_dragInteraction;
    __weak UIContextMenuConfiguration *_configuration;
    __weak UIDragItem *_dragItem;
    __weak UIImageView *_menuSnapshot;
    UIViewController *(^_preview)(CGFloat);
    void (^_opened)(void);
    void (^_closed)(void);
    BOOL _visible;
    BOOL _dragging;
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
        [self installMenuInteraction];
    }
    return self;
}

- (void)installMenuInteraction
{
    UIView *source = _source;
    if (_menuInteraction) [source removeInteraction:_menuInteraction];
    _menuInteraction = [[UIContextMenuInteraction alloc] initWithDelegate:self];
    [source addInteraction:_menuInteraction];
}

- (void)dealloc
{
    [_menuSnapshot removeFromSuperview];
}

- (void)resetLift
{
    [_menuInteraction dismissMenu];
    _configuration = nil;
    _dragItem = nil;
    _dragging = NO;
    [self menuDidClose];
}

- (void)setDragURL:(NSURL *)url
{
    if (_dragURL == url || [_dragURL isEqual:url]) return;
    if (_dragURL) [self resetLift];
    _dragURL = [url copy];
    [self updateDragInteraction];
}

- (void)setLibraryKey:(NSString *)key
{
    if (_libraryKey == key || [_libraryKey isEqual:key]) return;
    if (_libraryKey) [self resetLift];
    _libraryKey = [key copy];
    [self updateDragInteraction];
}

- (void)updateDragInteraction
{
    BOOL enabled = _dragURL || _libraryKey.length;
    if (enabled && !_dragInteraction) {
        _dragInteraction = [[UIDragInteraction alloc] initWithDelegate:self];
        _dragInteraction.enabled = YES;
        [_source addInteraction:_dragInteraction];
    } else if (!enabled && _dragInteraction) {
        [_source removeInteraction:_dragInteraction];
        _dragInteraction = nil;
        _dragItem = nil;
        _dragging = NO;
    }
}

- (void)detach
{
    _dragURL = nil;
    _libraryKey = nil;
    [self updateDragInteraction];
    [self resetLift];
    [_source removeInteraction:_menuInteraction];
    _menuInteraction = nil;
}

- (void)menuDidClose
{
    [_menuSnapshot removeFromSuperview];
    _menuSnapshot = nil;
    if (_visible) {
        _visible = NO;
        _closed();
    }
}

- (CGPoint)rowCenterInWindow:(UIWindow *)window
{
    UIView *source = _source;
    return [source convertPoint:CGPointMake(CGRectGetMidX(source.bounds), CGRectGetMidY(source.bounds))
                         toView:window];
}

- (CGPoint)previewCenterForSize:(CGSize)size anchorX:(CGFloat)anchorX inWindow:(UIWindow *)window
{
    CGRect safe = UIEdgeInsetsInsetRect(window.bounds, window.safeAreaInsets);
    CGPoint rowCenter = [self rowCenterInWindow:window];
    CGFloat halfWidth = size.width / 2;
    CGFloat halfHeight = size.height / 2;
    CGFloat minX = CGRectGetMinX(safe) + PuukPreviewHorizontalInset + halfWidth;
    CGFloat maxX = CGRectGetMaxX(safe) - PuukPreviewHorizontalInset - halfWidth;
    CGFloat centerX = (window.traitCollection.horizontalSizeClass == UIUserInterfaceSizeClassCompact || minX > maxX)
        ? CGRectGetMidX(safe)
        : MAX(minX, MIN(anchorX, maxX));
    CGFloat minY = CGRectGetMinY(safe) + halfHeight;
    CGFloat maxY = CGRectGetMaxY(safe) - halfHeight;
    CGFloat centerY = (minY <= maxY) ? MAX(minY, MIN(rowCenter.y, maxY)) : CGRectGetMidY(safe);
    return CGPointMake(centerX, centerY);
}

- (UITargetedPreview *)sourceDismissalPreview
{
    UIView *source = _source;
    UIWindow *window = source.window;
    if (!source || !window || source.hidden || source.alpha < 0.01 || CGRectIsEmpty(source.bounds)) return nil;
    CGRect rowInWindow = [source convertRect:source.bounds toView:window];
    if (!CGRectIntersectsRect(window.bounds, rowInWindow)) return nil;
    UIPreviewParameters *parameters = [UIPreviewParameters new];
    parameters.backgroundColor = UIColor.clearColor;
    parameters.visiblePath = [UIBezierPath bezierPathWithRoundedRect:source.bounds
                                                        cornerRadius:PuukRowCornerRadius];
    return [[UITargetedPreview alloc] initWithView:source parameters:parameters];
}

- (UITargetedDragPreview *)liftAtPoint:(CGPoint)point
{
    UIView *source = _source;
    UIWindow *window = source.window;
    if (!window) return nil;

    CGRect safe = UIEdgeInsetsInsetRect(window.bounds, window.safeAreaInsets);
    CGFloat width = MIN(PuukPreviewMaxWidth, CGRectGetWidth(safe) - 2 * PuukPreviewHorizontalInset);
    if (width <= 0) return nil;
    UIViewController *controller = _preview(width);
    if (!controller || controller.preferredContentSize.height <= 0) return nil;
    UIView *card = controller.view;
    card.frame = (CGRect){CGPointZero, controller.preferredContentSize};
    [card setNeedsLayout];
    [card layoutIfNeeded];

    // The lift is offscreen. Draw its artwork and labels before UIKit snapshots it.
    UIGraphicsImageRendererFormat *format = [UIGraphicsImageRendererFormat preferredFormat];
    format.opaque = NO;
    CGFloat displayScale = window.traitCollection.displayScale;
    if (displayScale > 0) format.scale = displayScale;
    UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:card.bounds.size format:format];
    UIImage *image = [renderer imageWithActions:^(UIGraphicsImageRendererContext *context) {
        [card.layer renderInContext:context.CGContext];
    }];
    UIImageView *snapshot = [[UIImageView alloc] initWithImage:image];
    snapshot.backgroundColor = UIColor.clearColor;
    snapshot.opaque = NO;

    CGPoint touch = [source convertPoint:point toView:window];
    CGPoint center = [self previewCenterForSize:card.bounds.size anchorX:touch.x inWindow:window];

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
    // A content controller makes vertical movement pan the preview instead
    // of tracking commands with the opening touch.
    id identifier = _libraryKey ?: (id)_dragURL;
    UIContextMenuConfiguration *configuration = [UIContextMenuConfiguration configurationWithIdentifier:identifier
        previewProvider:nil actionProvider:^UIMenu *(NSArray<UIMenuElement *> *suggestedActions) { return menu; }];
    UIDragItem *item = _dragging ? nil : _dragItem;
    UITargetedPreview *lift = [item.localObject isEqual:identifier] ? objc_getAssociatedObject(item, &PuukLiftKey) : nil;
    objc_setAssociatedObject(configuration, &PuukLiftKey, lift ?: [self liftAtPoint:location], OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    _configuration = configuration;
    return configuration;
}

- (UITargetedPreview *)contextMenuInteraction:(UIContextMenuInteraction *)interaction
                                configuration:(UIContextMenuConfiguration *)configuration
        highlightPreviewForItemWithIdentifier:(id<NSCopying>)identifier
{
    UITargetedDragPreview *lift = objc_getAssociatedObject(configuration, &PuukLiftKey);
    UIWindow *window = _source.window;
    if (!window || lift.target.container != window || configuration != _configuration) return nil;

    // UIKit lifts the highlight before it commits to showing the menu. Reserve
    // the card's frame now, but keep both the image and its shadow off the row.
    // iOS 27 needs a live source independent of the detached drag preview.
    UIImageView *snapshot = [[UIImageView alloc] initWithFrame:lift.view.bounds];
    snapshot.center = lift.target.center;
    UIPreviewParameters *parameters = [lift.parameters copy];
    parameters.shadowPath = [UIBezierPath bezierPath];
    snapshot.accessibilityElementsHidden = YES;
    [_menuSnapshot removeFromSuperview];
    [window insertSubview:snapshot atIndex:0];
    _menuSnapshot = snapshot;
    return [[UITargetedPreview alloc] initWithView:snapshot parameters:parameters];
}

- (UITargetedPreview *)contextMenuInteraction:(UIContextMenuInteraction *)interaction
                                configuration:(UIContextMenuConfiguration *)configuration
        dismissalPreviewForItemWithIdentifier:(id<NSCopying>)identifier
{
    if (_dragging) return nil;
    return [self sourceDismissalPreview];
}

- (void)contextMenuInteraction:(UIContextMenuInteraction *)interaction
   willDisplayMenuForConfiguration:(UIContextMenuConfiguration *)configuration
              animator:(id<UIContextMenuInteractionAnimating>)animator
{
    if (interaction != _menuInteraction || configuration != _configuration) return;
    UITargetedDragPreview *lift = objc_getAssociatedObject(configuration, &PuukLiftKey);
    _menuSnapshot.image = ((UIImageView *)lift.view).image;
    if (!_visible) {
        _visible = YES;
        _opened();
    }
}

- (void)contextMenuInteraction:(UIContextMenuInteraction *)interaction
       willEndForConfiguration:(UIContextMenuConfiguration *)configuration
                      animator:(id<UIContextMenuInteractionAnimating>)animator
{
    if (configuration != _configuration) return;
    _configuration = nil;
    UIImageView *snapshot = _menuSnapshot;
    _menuSnapshot = nil;
    if (animator) {
        [animator addCompletion:^{ [snapshot removeFromSuperview]; }];
    } else {
        [snapshot removeFromSuperview];
    }
    if (_dragging) {
        // UIKit keeps the old interaction busy through the drag's return.
        // A second hold needs its own highlight while the row stays locked.
        [self installMenuInteraction];
    } else {
        [self menuDidClose];
    }
}

- (NSArray<UIDragItem *> *)dragInteraction:(UIDragInteraction *)interaction
                  itemsForBeginningSession:(id<UIDragSession>)session
{
    NSURL *url = _dragURL;
    if (interaction != _dragInteraction) return @[];
    BOOL local = _libraryKey.length && [PuukLibraryDrop prepareSession:session from:_source key:_libraryKey];
    if (!local && !url) return @[];
    NSItemProvider *provider;
    if (url) {
        provider = [[NSItemProvider alloc] initWithObject:url];
        [provider registerObject:url.absoluteString visibility:NSItemProviderRepresentationVisibilityAll];
    } else {
        provider = [NSItemProvider new];
        [provider registerDataRepresentationForTypeIdentifier:@"com.fishtries.puuk.library-item"
            visibility:NSItemProviderRepresentationVisibilityOwnProcess
            loadHandler:^NSProgress *(void (^completion)(NSData *, NSError *)) {
                completion([NSData data], nil);
                return nil;
            }];
    }
    UIDragItem *item = [[UIDragItem alloc] initWithItemProvider:provider];
    item.localObject = _libraryKey ?: (id)url;
    UIContextMenuConfiguration *configuration = _configuration;
    UITargetedPreview *lift = [item.localObject isEqual:configuration.identifier] ? objc_getAssociatedObject(configuration, &PuukLiftKey) : nil;
    objc_setAssociatedObject(item, &PuukLiftKey, lift ?: [self liftAtPoint:[session locationInView:_source]], OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    _dragItem = item;
    return @[item];
}

- (UITargetedDragPreview *)dragInteraction:(UIDragInteraction *)interaction
                     previewForLiftingItem:(UIDragItem *)item session:(id<UIDragSession>)session
{
    return objc_getAssociatedObject(item, &PuukLiftKey);
}

- (UITargetedDragPreview *)dragInteraction:(UIDragInteraction *)interaction
                  previewForCancellingItem:(UIDragItem *)item
                               withDefault:(UITargetedDragPreview *)defaultPreview
{
    UIView *source = _source;
    UIWindow *window = source.window;
    if (interaction != _dragInteraction || ![item.localObject isEqual:(_libraryKey ?: (id)_dragURL)] ||
        !window || source.hidden || source.alpha < 0.01 || CGRectIsEmpty(source.bounds)) return nil;
    CGPoint rowCenter = [self rowCenterInWindow:window];
    if (!CGRectContainsPoint(window.bounds, rowCenter)) return nil;
    CGPoint center = [self previewCenterForSize:defaultPreview.size anchorX:rowCenter.x inWindow:window];
    UIDragPreviewTarget *target = [[UIDragPreviewTarget alloc] initWithContainer:window center:center];
    return [defaultPreview retargetedPreviewWithTarget:target];
}

- (void)dragInteraction:(UIDragInteraction *)interaction sessionWillBegin:(id<UIDragSession>)session
{
    if (interaction == _dragInteraction) _dragging = YES;
}

- (BOOL)dragInteraction:(UIDragInteraction *)interaction sessionAllowsMoveOperation:(id<UIDragSession>)session
{
    return _libraryKey.length > 0;
}

- (BOOL)dragInteraction:(UIDragInteraction *)interaction sessionIsRestrictedToDraggingApplication:(id<UIDragSession>)session
{
    return _dragURL == nil;
}

- (void)dragInteraction:(UIDragInteraction *)interaction session:(id<UIDragSession>)session
    didEndWithOperation:(UIDropOperation)operation
{
    UIDragItem *item = _dragItem;
    if (item && [session.items containsObject:item]) _dragItem = nil;
    if (interaction == _dragInteraction && _dragging) {
        _dragging = NO;
        if (!_configuration) [self menuDidClose];
    }
}
@end
