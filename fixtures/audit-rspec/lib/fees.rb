# frozen_string_literal: true

module Fees
  # Called by the kept case and the redundant one, checked by the kept case only.
  def self.add_fee(amount, rate)
    (amount * (1 + rate)).round
  end

  # Called only by the case that asserts nothing about what it returns.
  def self.band_for(amount)
    if amount > 500
      return "large"
    end
    "small"
  end
end
