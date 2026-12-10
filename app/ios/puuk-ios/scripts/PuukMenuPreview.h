#import <UIKit/UIKit.h>
#import <QuartzCore/QuartzCore.h>
#include <math.h>

// Reuse the image already loaded by CoverImage, including its offline fallback.
static UIImage *PuukFindMenuArtwork(UIView *view)
{
    if ([view isKindOfClass:UIImageView.class] &&
        CGRectGetWidth(view.bounds) >= 24 && CGRectGetHeight(view.bounds) >= 24) {
        return ((UIImageView *)view).image;
    }
    for (UIView *child in view.subviews) {
        UIImage *image = PuukFindMenuArtwork(child);
        if (image) return image;
    }
    return nil;
}

static UILabel *PuukMenuLabel(NSString *text, UIFontTextStyle style,
                              CGFloat size, UIFontWeight weight, UIColor *color, NSInteger lines)
{
    UILabel *label = [UILabel new];
    label.text = text;
    label.textColor = color;
    label.font = [[UIFontMetrics metricsForTextStyle:style]
        scaledFontForFont:[UIFont systemFontOfSize:size weight:weight]];
    label.adjustsFontForContentSizeCategory = YES;
    label.numberOfLines = lines;
    label.lineBreakMode = NSLineBreakByTruncatingTail;
    return label;
}

static UIViewController *PuukCreateMenuPreview(NSString *title, NSString *subtitle,
                                               NSString *detail, NSString *symbol,
                                               UIImage *artwork, CGFloat width)
{
    const CGFloat artworkSize = 76;
    const CGFloat padding = 14;
    UIViewController *controller = [UIViewController new];
    controller.overrideUserInterfaceStyle = UIUserInterfaceStyleDark;
    UIView *card = controller.view;
    card.backgroundColor = [UIColor colorWithRed:28.0/255 green:28.0/255 blue:34.0/255 alpha:1];
    card.layer.cornerRadius = 18;
    card.layer.cornerCurve = kCACornerCurveContinuous;
    card.layer.borderWidth = 1;
    card.layer.borderColor = [UIColor colorWithWhite:1 alpha:0.09].CGColor;
    card.clipsToBounds = YES;

    UIImageView *cover = [UIImageView new];
    cover.backgroundColor = [UIColor colorWithWhite:1 alpha:0.08];
    cover.layer.cornerRadius = 10;
    cover.clipsToBounds = YES;
    cover.accessibilityElementsHidden = YES;
    if (artwork) {
        cover.image = artwork;
        cover.contentMode = UIViewContentModeScaleAspectFill;
    } else {
        UIImageSymbolConfiguration *config = [UIImageSymbolConfiguration configurationWithPointSize:29];
        cover.image = [UIImage systemImageNamed:symbol.length ? symbol : @"music.note" withConfiguration:config];
        cover.tintColor = [UIColor colorWithWhite:1 alpha:0.6];
        cover.contentMode = UIViewContentModeCenter;
    }

    UIStackView *labels = [UIStackView new];
    labels.axis = UILayoutConstraintAxisVertical;
    labels.spacing = 3;
    [labels addArrangedSubview:PuukMenuLabel(title, UIFontTextStyleHeadline, 18,
                                            UIFontWeightBold, UIColor.whiteColor, 2)];
    if (subtitle.length) {
        [labels addArrangedSubview:PuukMenuLabel(subtitle, UIFontTextStyleSubheadline, 14,
                                                UIFontWeightMedium, [UIColor colorWithWhite:0.81 alpha:1], 1)];
    }
    if (detail.length) {
        [labels addArrangedSubview:PuukMenuLabel(detail, UIFontTextStyleFootnote, 13,
                                                UIFontWeightRegular, [UIColor colorWithWhite:0.67 alpha:1], 2)];
    }

    UIStackView *row = [[UIStackView alloc] initWithArrangedSubviews:@[cover, labels]];
    row.alignment = UIStackViewAlignmentCenter;
    row.spacing = 12;
    row.translatesAutoresizingMaskIntoConstraints = NO;
    [card addSubview:row];
    [NSLayoutConstraint activateConstraints:@[
        [cover.widthAnchor constraintEqualToConstant:artworkSize],
        [cover.heightAnchor constraintEqualToConstant:artworkSize],
        [row.leadingAnchor constraintEqualToAnchor:card.leadingAnchor constant:padding],
        [row.trailingAnchor constraintEqualToAnchor:card.trailingAnchor constant:-padding],
        [row.topAnchor constraintEqualToAnchor:card.topAnchor constant:padding],
        [row.bottomAnchor constraintEqualToAnchor:card.bottomAnchor constant:-padding],
    ]];
    CGSize contentSize = [row systemLayoutSizeFittingSize:CGSizeMake(width - 2 * padding, 0)
                            withHorizontalFittingPriority:UILayoutPriorityRequired
                                  verticalFittingPriority:UILayoutPriorityFittingSizeLevel];
    controller.preferredContentSize = CGSizeMake(width, ceil(contentSize.height) + 2 * padding);
    return controller;
}
