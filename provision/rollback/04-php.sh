#!/usr/bin/env bash
set -e

echo "⏪ Rolling back 04-php..."
rm -f /etc/php/8.3/mods-available/99-nioxon-settings.ini 2>/dev/null || true
rm -f /etc/php/8.3/fpm/conf.d/99-nioxon-settings.ini 2>/dev/null || true
rm -f /etc/php/8.3/cli/conf.d/99-nioxon-settings.ini 2>/dev/null || true
systemctl restart php8.3-fpm 2>/dev/null || true
echo "✔ 04-php rollback complete"
