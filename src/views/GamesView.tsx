// @LOCKED-CORE: DO NOT MODIFY EXISTING LOGIC OR LAYOUT
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * JIT Gaming Arena View — Delegates cleanly to the modular `src/gaming/` engine
 */

import React from 'react';
import { NavTab } from '../types';
import { GamingHub } from '../gaming/GamingHub';

interface GamesViewProps {
  onNavigate: (tab: NavTab) => void;
}

export const GamesView: React.FC<GamesViewProps> = ({ onNavigate }) => {
  return <GamingHub onNavigate={onNavigate} />;
};
