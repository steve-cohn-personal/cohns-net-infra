# ---------------------------------------------------------------------------
# Amazon SES — the API sends mail as recipes@cohns.net: the recipe newsletter
# (confirm-by-email signup, one-click unsubscribe) and class confirmations.
# Prod only: dev/stage have no SES identity, so their API leaves email off.
#
# Coexists with Google Workspace, which owns cohns.net's inbound mail and
# day-to-day sending:
#   - DKIM: SES signs with its own three keys (<token>._domainkey), separate from
#     Google's selector "google". d=cohns.net, so DMARC aligns.
#   - SPF: bounces go to the custom MAIL FROM mail.cohns.net (its own MX + SPF),
#     so the apex SPF record (Google-only, live/shared-services) is untouched.
#     DMARC is aspf=r (relaxed), so mail.cohns.net aligns with From: cohns.net.
#   - DMARC itself (p=quarantine, live/shared-services) needs no change.
#
# A new account starts in the SES sandbox: it can only send to verified
# addresses, 200/day. Leaving it is a support request the account owner files
# (SES console → Get set up → Request production access); it is not Terraform.
# ---------------------------------------------------------------------------

locals {
  ses_enabled   = var.environment == "prod"
  ses_domain    = "cohns.net"
  ses_from      = "recipes@cohns.net"
  ses_mail_from = "mail.cohns.net"
}

data "aws_region" "current" {}

# Every message the API sends names this configuration set: it carries the
# reputation metrics the alarms below watch, and per-message suppression.
resource "aws_sesv2_configuration_set" "main" {
  count                  = local.ses_enabled ? 1 : 0
  configuration_set_name = "comments-${var.environment}"

  reputation_options {
    reputation_metrics_enabled = true
  }
  sending_options {
    sending_enabled = true
  }
  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }

  # The provider reads back an empty delivery_options block (max_delivery_seconds
  # = 0) that isn't declared here, so every plan "removes" it, and the ses_send
  # policy document re-reads because it depends on this resource. SES defaults
  # (TLS optional, 14 h retry window) are what we want.
  lifecycle {
    ignore_changes = [delivery_options]
  }

  tags = local.tags
}

# Account-wide: an address that hard-bounces or files a complaint is never mailed
# again, whatever the app does. Sending to it fails fast instead of hurting the
# account's reputation.
resource "aws_sesv2_account_suppression_attributes" "this" {
  count              = local.ses_enabled ? 1 : 0
  suppressed_reasons = ["BOUNCE", "COMPLAINT"]
}

resource "aws_sesv2_email_identity" "domain" {
  count                  = local.ses_enabled ? 1 : 0
  email_identity         = local.ses_domain
  configuration_set_name = aws_sesv2_configuration_set.main[0].configuration_set_name

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }

  tags = local.tags
}

# Easy DKIM: SES always issues exactly three tokens.
resource "aws_route53_record" "ses_dkim" {
  provider = aws.dns
  count    = local.ses_enabled ? 3 : 0

  zone_id = var.hosted_zone_id
  name    = "${aws_sesv2_email_identity.domain[0].dkim_signing_attributes[0].tokens[count.index]}._domainkey.${local.ses_domain}"
  type    = "CNAME"
  ttl     = 1800
  records = ["${aws_sesv2_email_identity.domain[0].dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}

resource "aws_sesv2_email_identity_mail_from_attributes" "domain" {
  count                  = local.ses_enabled ? 1 : 0
  email_identity         = aws_sesv2_email_identity.domain[0].email_identity
  mail_from_domain       = local.ses_mail_from
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

resource "aws_route53_record" "ses_mail_from_mx" {
  provider = aws.dns
  count    = local.ses_enabled ? 1 : 0

  zone_id = var.hosted_zone_id
  name    = local.ses_mail_from
  type    = "MX"
  ttl     = 3600
  records = ["10 feedback-smtp.${data.aws_region.current.region}.amazonses.com"]
}

resource "aws_route53_record" "ses_mail_from_spf" {
  provider = aws.dns
  count    = local.ses_enabled ? 1 : 0

  zone_id = var.hosted_zone_id
  name    = local.ses_mail_from
  type    = "TXT"
  ttl     = 3600
  records = ["v=spf1 include:amazonses.com ~all"]
}

# The API task may send only as recipes@cohns.net, only through this identity and
# configuration set. Nothing else in the account can be impersonated from it.
data "aws_iam_policy_document" "ses_send" {
  count = local.ses_enabled ? 1 : 0

  statement {
    sid       = "SendAsRecipes"
    actions   = ["ses:SendEmail", "ses:SendRawEmail"]
    resources = [aws_sesv2_email_identity.domain[0].arn, aws_sesv2_configuration_set.main[0].arn]

    condition {
      test     = "StringEquals"
      variable = "ses:FromAddress"
      values   = [local.ses_from]
    }
  }
}

resource "aws_iam_policy" "ses_send" {
  count  = local.ses_enabled ? 1 : 0
  name   = "comments-${var.environment}-ses-send"
  policy = data.aws_iam_policy_document.ses_send[0].json
  tags   = local.tags
}

resource "aws_iam_role_policy_attachment" "ses_send" {
  count      = local.ses_enabled ? 1 : 0
  role       = module.service.task_role_name
  policy_arn = aws_iam_policy.ses_send[0].arn
}

# Reputation alarms. AWS puts an account under review at a 5% bounce rate or a
# 0.1% complaint rate, and can pause sending at roughly double that. Alarm at half
# of the review thresholds so there is time to act. These are account-wide
# metrics SES publishes on its own (no dimensions); they stay empty until mail
# is sent, hence notBreaching.
resource "aws_cloudwatch_metric_alarm" "ses_bounce_rate" {
  count               = local.ses_enabled ? 1 : 0
  alarm_name          = "comments-${var.environment}-ses-bounce-rate"
  alarm_description   = "SES bounce rate is over 2.5%. AWS reviews accounts at 5%. Check who is being mailed (stale or mistyped addresses)."
  namespace           = "AWS/SES"
  metric_name         = "Reputation.BounceRate"
  statistic           = "Maximum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 0.025
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = local.tags
}

resource "aws_cloudwatch_metric_alarm" "ses_complaint_rate" {
  count               = local.ses_enabled ? 1 : 0
  alarm_name          = "comments-${var.environment}-ses-complaint-rate"
  alarm_description   = "SES complaint rate is over 0.05%. AWS reviews accounts at 0.1%. Someone marked a message as spam; check the unsubscribe path."
  namespace           = "AWS/SES"
  metric_name         = "Reputation.ComplaintRate"
  statistic           = "Maximum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 0.0005
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = local.tags
}
