# frozen_string_literal: true

# One spec file with one case of each shape `covergen audit` acts on for rspec.
# The comments say what the audit is expected to report; src/fixtures.test.ts
# is what proves it. Keep the case names stable: later demos reuse them.

require "fees"

RSpec.describe Fees do
  describe ".add_fee" do
    # keeps: calls the code and checks what came back.
    it "adds the fee and rounds" do
      expect(described_class.add_fee(200, 0.05)).to eq(210)
    end

    # redundant: same lines as the kept case, and it asserts on an input, so no
    # planted bug in add_fee can make it fail.
    it "leaves the amount alone" do
      amount = 200
      described_class.add_fee(amount, 0.05)
      expect(amount).to eq(200)
    end
  end

  # Not a case to the audit: a brace one-liner has no `end` of its own, and the
  # next `end` at its indent closes the describe below it, so its span cannot be
  # bounded and the lister leaves it out.
  it("is a module") { expect(described_class).to be_a(Module) }

  describe ".band_for" do
    # weak_static: runs band_for, which nothing else reaches, then asserts only
    # that something came back. That catches a bug that returns nothing and no
    # other, so the case is weak but not removable: a rewrite candidate.
    it "bands a large amount" do
      expect(described_class.band_for(900)).to be_truthy
    end
  end
end
